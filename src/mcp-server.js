#!/usr/bin/env node
// MCP server (stdio). Never write to stdout here except via the MCP transport.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { runSuite, isGreen } from './runner.js';
import { writeReports } from './reporter.js';
import { cmEnabledOf, cmText } from './environments.js';
import { loadApis, loadConfig, loadEnvFile, findApi, saveApi } from './store.js';
import { validateApi, lintSuite } from './validate.js';
import { listRuns, readRun, readLive } from './runs.js';
import { collectIssues } from './issues.js';
import { exportRun } from './export.js';
import { writeControl } from './control.js';
import { REPORTS_DIR } from './paths.js';
import path from 'node:path';

const INSTRUCTIONS = `Declarative API test suite: one JSON definition per API in apis/, run in "order" with shared variables.
Workflow for a new API: list_apis (what exists) -> get_api on a similar API (copy its conventions) -> add_api / add_test ->
validate_apis (fix every error and warning) -> run_api while iterating (its dependsOn APIs run first automatically) -> get_test_result for any failure ->
THEN stop: do NOT start the whole suite on your own (a full run takes 12-15 minutes and the user does not want long runs every time). Verify with run_api on the API you touched and say that the other APIs were not re-run. Use run_suite (background: true, follow with run_status) only when the user asks for the full suite.
Probe first: when the real response is unknown, write loose expectations, run once, read the response with get_test_result, then tighten.
Never put secrets in definitions (use {{env.NAME}}). Never weaken an assertion to get green: a genuine API defect keeps its strict assertion and fails in every run (document the root
cause with the "issue" text); there is no "known issue" status. run_api / run_suite send REAL requests (including create/update/delete) to the configured environment.
To share a finished run with other people use export_run (format html = one self-contained file that looks exactly like the run viewer; csv = one row per test for Excel) and give the user the file path.`;

const server = new McpServer({ name: 'api-automation', version: '2.0.0' }, { instructions: INSTRUCTIONS });

const text = (t, isError = false) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }], isError });
const guard = (fn) => async (args) => {
  try { return await fn(args ?? {}); } catch (e) { return text(e.message, true); }
};
const tool = (name, title, description, inputSchema, annotations, handler) =>
  server.registerTool(name, { title, description, inputSchema, annotations }, guard(handler));
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE_DEFS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const SEND_REQUESTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

// ---------- schemas (permissive on purpose: validate_apis / the engine are the source of truth) ----------
const rule = z.any().describe('literal value, or {operator: arg}: equals notEquals type exists contains containsAll notContains matches gt gte lt lte length sum minLength maxLength in notEmpty every');
const testSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']),
  path: z.string().optional().describe('Appended to the base URL; may contain {{vars.x}}, {{env.X}}, {{config.x}}, {{$uuid}}, {{$randomString}}...'),
  url: z.string().optional().describe('Absolute URL (overrides baseUrl + path)'),
  headers: z.record(z.union([z.string(), z.null()])).optional().describe('null drops an inherited header'),
  query: z.record(z.any()).optional(),
  body: z.any().optional().describe('JSON request body; {"$merge": ["{{vars.obj}}", {...changes}]} copies a saved object and overrides fields'),
  form: z.record(z.any()).optional().describe('x-www-form-urlencoded body'),
  auth: z.any().optional().describe('Override API-level auth, or "none"'),
  expect: z.object({ status: z.union([z.number(), z.array(z.number())]) }).passthrough()
    .describe('{status, maxTimeMs?, headers?, body?: {"$.path": rule}, bodyContains?, bodyEmpty?, schema?}'),
  extract: z.record(z.union([z.string(), z.object({ path: z.string(), pick: z.union([z.number(), z.literal('random')]).optional() })])).optional()
    .describe('{var: "$.json.path" | "header:Name" | "status" | {path, pick}}; pick = list index or "random" (a random element of the list); shared with every later test and API'),
  setVars: z.record(z.any()).optional().describe('Globals generated once before the request'),
  poll: z.object({ until: z.record(z.any()) }).passthrough().optional().describe('GET only: repeat until the body rules in `until` hold'),
  scenario: z.enum(['positive', 'negative']).optional().describe('Inferred from expect.status when omitted'),
  issue: z.string().optional().describe('Root cause of an API defect this test exposes. Documentation only: the test stays strict and keeps failing until the API is fixed'),
  skip: z.union([z.boolean(), z.string()]).optional(),
  retries: z.number().optional(),
  timeoutMs: z.number().optional(),
}).passthrough();

const apiSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  order: z.number().optional().describe('Lower runs first (default 1000)'),
  dependsOn: z.array(z.string()).optional().describe('APIs that must run first; pulled in automatically'),
  baseUrl: z.string().optional(),
  baseUrls: z.record(z.string()).optional().describe('Per-environment base URLs'),
  auth: z.any().optional().describe('"none" | {type: bearer|basic|apikey|oauth2_client_credentials, ...}'),
  headers: z.record(z.string()).optional(),
  setVars: z.record(z.any()).optional().describe('Globals generated once when the API starts'),
  timeoutMs: z.number().optional(),
  retries: z.number().optional(),
  tests: z.array(testSchema).min(1),
}).passthrough();

const runOpts = {
  env: z.string().optional().describe('Environment name from config/config.json'),
  assertions: z.string().optional().describe('The expectations that judge the run: "standard" (the expect of each test) or a release such as "2026.09" / "2026.11" (the expectRelease of the tests that have one; the others keep their standard expect). Default: the one saved in the viewer, else the vars.release of the environment, else standard'),
  tags: z.array(z.string()).optional(),
  test: z.string().optional().describe('Only tests whose name contains this text (in the APIs you named)'),
  scenario: z.enum(['all', 'positive', 'negative']).optional().describe('all (default), positive or negative tests only. A negative run also executes the positive steps that create the data the negative tests need (marked setup)'),
  versions: z.array(z.string()).optional().describe('Only the tests of these API versions, e.g. ["v1", "v2"] (the /v1/ /v2/ ... of the request path), or ["latest"] = only the newest version the suite has of every API call. Default: every version. Tests of other versions that create data the chosen ones need still run (marked setup); the token pre-test always runs'),
  dependencies: z.enum(['full', 'setup']).optional().describe('full (default): the APIs a chosen API depends on run all their tests; setup: only the setup steps that are needed (what the viewer does)'),
  name: z.string().optional().describe('Name of the run (default: an automatic suggestion such as "Accounts · Positive · sat · 4 Nov 02:46")'),
  group: z.string().optional().describe('Run only one API group (its tag or name from config.groups, e.g. "reporting-entity-apis"). Runs of DIFFERENT groups may execute at the same time: start one run_suite per group with background: true to run them in parallel. Never two runs of the same group at once.'),
  bail: z.boolean().optional(),
  background: z.boolean().optional().describe('Return immediately with the run id and keep executing; follow with run_status. Use it for runs longer than a minute (a full suite takes 10-15 minutes)'),
};

// ---------- helpers ----------
const brief = (api, t) => ({
  api: api.name, test: t.name, status: t.status, scenario: t.scenario, http: t.response?.status,
  ...(t.issue ? { issue: t.issue } : {}),
  message: t.error ?? (t.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.desc}: ${a.message}`).join('; '),
});
const pick = (run, ...statuses) => run.apis.flatMap((a) => a.tests.filter((t) => statuses.includes(t.status)).map((t) => brief(a, t)));
const runDigest = (run) => ({
  green: isGreen(run) && run.meta.status === 'finished', status: run.meta.status, name: run.meta.name, summary: run.summary,
  ...(run.meta.criticalStop ? { criticalStop: run.meta.criticalStop } : {}),   // a critical step failed: the run ended there, the result is a failure (api, test, why, reason, notRun)
  regressions: pick(run, 'failed', 'error'),
  slowerThanBefore: run.apis.flatMap((x) => x.tests.filter((t) => t.perf).map((t) => ({ api: x.name, test: t.name, ms: t.perf.ms, previousMs: t.perf.previousMs, percent: t.perf.percent }))),   // performance WARNINGS: passed, but slower than the last time
  overTimeLimit: run.apis.flatMap((x) => x.tests.filter((t) => t.overLimit).map((t) => ({ api: x.name, test: t.name, ms: t.overLimit.ms, limitMs: t.overLimit.limitMs }))),   // over their maxTimeMs: WARNINGS, never failures
  setupErrors: run.apis.filter((a) => a.setupError).map((a) => ({ api: a.name, error: a.setupError })),
});
const keepRuns = () => loadConfig().settings?.reportsKeep ?? 40;
const runAndReport = async ({ background, ...opts }) => {
  if (background) {
    // Return as soon as the run has started; it keeps executing inside this server process. Follow it with run_status / get_run or the viewer.
    const started = await new Promise((resolveStart, rejectStart) => {
      runSuite({ ...opts, onStart: resolveStart })
        .then((result) => { if (result.summary.apis) writeReports(result, undefined, { keep: keepRuns() }); })
        .catch(rejectStart); // before the start: reported to the caller; after: the run is marked "aborted" in its live status
    });
    return text({ started: true, runId: started.id, env: started.env, plannedTests: started.total, apis: started.plan.map((p) => `${p.name} (${p.total})`), follow: 'run_status, then get_run with this runId when it is finished; or npm run ui' });
  }
  const result = await runSuite(opts);
  const files = result.summary.apis ? writeReports(result, undefined, { keep: keepRuns() }) : null;
  return text({ ...runDigest(result), report: files?.html, viewer: 'npm run ui' });
};

// ---------- read tools ----------
tool('list_apis', 'List APIs', 'List all API definitions with tags, order, dependencies, tests and validation problems, plus the available environments.', {}, READ, async () => text({
  environments: Object.keys(loadConfig().environments),
  tenants: Object.fromEntries(Object.entries(loadConfig().environments).map(([k, e]) => [k, cmText(cmEnabledOf(e)) || 'unknown'])),   // "CM On" = X-Lonestar-Cmid is sent and the CM cases run, "CM Off" = neither
  apis: loadApis().map((a) => ({
    file: a.file, name: a.def?.name, order: a.def?.order ?? 1000, tags: a.def?.tags ?? [], dependsOn: a.def?.dependsOn ?? [],
    valid: !a.errors.length, errors: a.errors,
    tests: (a.def?.tests ?? []).map((t) => `${t.method} ${t.path ?? t.url} - ${t.name}${t.issue ? ' [issue documented]' : ''}${t.skip ? ' [skipped]' : ''}`),
  })),
}));

tool('get_api', 'Get API definition', 'Return the full JSON definition of one API (use it as the template for the next one).', { api: z.string().describe('API name or file name') }, READ, async ({ api }) => {
  const found = findApi(loadApis(), api);
  return found ? text(found.def ?? found.errors) : text(`API "${api}" not found`, true);
});

tool('validate_apis', 'Validate definitions', 'Check every definition without making requests: structure plus cross-file lint (undefined variables, run order, dependsOn, typos in operators, bad JSONPath, missing env vars, loose status lists).',
  { strict: z.boolean().optional().describe('Treat warnings as failures') }, READ, async ({ strict }) => {
    loadEnvFile();
    const apis = loadApis();
    const issues = lintSuite(apis, { config: loadConfig(), env: process.env });
    const errors = issues.filter((i) => i.level === 'error');
    const warnings = issues.filter((i) => i.level === 'warning');
    return text({
      ok: apis.every((a) => !a.errors.length) && !errors.length && !(strict && warnings.length),
      structuralErrors: apis.filter((a) => a.errors.length).map((a) => ({ file: a.file, errors: a.errors })),
      lintErrors: errors, warnings, files: apis.length,
    });
  });

tool('list_runs', 'List runs', 'List previous runs (newest first) with their summaries.', { limit: z.number().optional() }, READ,
  async ({ limit }) => text(listRuns().slice(0, limit ?? 20)));

tool('run_status', 'Live run status', 'Status of the newest run, including one that is executing right now: status (running/finished/aborted/interrupted), progress done/total, the test running at this moment, counts so far and the regressions found so far.',
  {}, READ, async () => {
    const [latest] = listRuns();
    if (!latest) return text('No runs yet. Start one with run_suite (background: true).', true);
    const live = readLive(latest.id);
    const partial = readRun(latest.id);
    return text({
      run: latest.id, status: latest.status, startedAt: latest.startedAt, env: latest.env, tenant: cmText(latest.cmEnabled) || 'unknown',
      progress: live?.progress ?? { done: latest.summary.total, total: latest.summary.total },
      current: live?.current ?? null, counts: live?.counts ?? latest.counts,
      elapsedMs: ['running', 'paused'].includes(latest.status) ? Date.now() - Date.parse(latest.startedAt) : latest.durationMs,
      regressionsSoFar: partial ? pick(partial, 'failed', 'error') : [], ...(live?.error ? { error: live.error } : {}),
    });
  });

tool('get_run', 'Get run digest', 'Digest of a run (default: latest): summary, failures/errors, setup errors. Use get_test_result for the full request/response of a test.',
  { run: z.string().optional().describe('Run id or "latest"') }, READ, async ({ run }) => {
    const r = readRun(run ?? 'latest');
    return r ? text({ run: run ?? 'latest', startedAt: r.meta.startedAt, env: r.meta.env, tenant: cmText(r.meta.cmEnabled) || 'unknown', ...runDigest(r) }) : text('No such run. Use list_runs, or run_suite first.', true);
  });

tool('get_test_result', 'Get test result', 'Full request, response, assertions (expected/actual) and saved variables of one test from a run. Secrets are masked.',
  { api: z.string().describe('API name or file name'), test: z.string().describe('Exact test name, or a unique part of it'), run: z.string().optional().describe('Run id or "latest"') }, READ,
  async ({ api, test, run }) => {
    const r = readRun(run ?? 'latest');
    if (!r) return text('No such run. Use list_runs, or run_suite first.', true);
    const a = r.apis.find((x) => x.name.toLowerCase() === api.toLowerCase() || x.file.toLowerCase() === api.toLowerCase() || x.file.toLowerCase() === `${api.toLowerCase()}.json`);
    if (!a) return text(`API "${api}" is not in this run (it has: ${r.apis.map((x) => x.name).join(', ')})`, true);
    const exact = a.tests.filter((t) => t.name === test);
    const hits = exact.length ? exact : a.tests.filter((t) => t.name.toLowerCase().includes(test.toLowerCase()));
    if (hits.length !== 1) return text(hits.length ? `Ambiguous, ${hits.length} tests match:\n- ${hits.map((t) => t.name).join('\n- ')}` : `No test matching "${test}" in ${a.name}`, true);
    return text(hits[0]);
  });

tool('get_last_report', 'Get latest results.json', 'The latest results.json (optionally only regressions/errors). Large: prefer get_run and get_test_result.',
  { failuresOnly: z.boolean().optional() }, READ, async ({ failuresOnly }) => {
    const r = readRun('latest');
    if (!r) return text('No report yet. Run run_suite first.', true);
    if (failuresOnly) {
      r.apis = r.apis.map((a) => ({ ...a, tests: a.tests.filter((t) => ['failed', 'error'].includes(t.status)) })).filter((a) => a.tests.length || a.setupError);
    }
    return text(r);
  });

tool('export_run', 'Export a run to share', 'Write a finished run to a file you can send to other people: format "html" = ONE self-contained page that is the run viewer with all the data embedded (every request/response, header, assertion and root cause, opens in any browser, no server needed); "csv" = one row per test for Excel; "all" = both. Defaults to the latest finished run and the exports/ folder. Returns the file paths.',
  { run: z.string().optional().describe('run id (default latest)'), format: z.enum(['html', 'csv', 'all']).optional(), out: z.string().optional().describe('target file or folder (default exports/)') }, WRITE_DEFS,
  async ({ run, format, out }) => text(exportRun({ run, format: format ?? 'html', out })));

tool('api_issues', 'API issues register', 'The register of API defects: tests that document a root cause ("issue"), grouped by root cause, with their status in the latest run (a test that fails is an issue in every run).', {}, READ,
  async () => text(collectIssues()));

// ---------- definition tools ----------
tool('add_api', 'Create or replace an API', 'Create (or overwrite) an API definition in apis/. Validated before writing; run validate_apis afterwards for the cross-file lint.', {
  spec: apiSchema, overwrite: z.boolean().optional(), file: z.string().optional().describe('File name inside apis/, default <slug>.json'),
}, { ...WRITE_DEFS, destructiveHint: true }, async ({ spec, overwrite, file }) => {
  const rel = saveApi(spec, { overwrite, file });
  return text(`Saved apis/${rel} (${spec.tests.length} tests). Next: validate_apis, then run_api.`);
});

tool('add_test', 'Add or replace a test', 'Append a test to an existing API, or replace the test with the same name.', { api: z.string(), test: testSchema, position: z.number().optional().describe('0-based index to insert at (default: end)') }, WRITE_DEFS,
  async ({ api, test, position }) => {
    const found = findApi(loadApis(), api);
    if (!found?.def) return text(`API "${api}" not found or unreadable`, true);
    const def = found.def;
    const i = def.tests.findIndex((t) => t.name === test.name);
    if (i >= 0) def.tests[i] = test;
    else if (Number.isInteger(position)) def.tests.splice(Math.max(0, Math.min(position, def.tests.length)), 0, test);
    else def.tests.push(test);
    const errors = validateApi(def);
    if (errors.length) return text(`Invalid:\n- ${errors.join('\n- ')}`, true);
    saveApi(def, { overwrite: true, file: found.file });
    return text(`${i >= 0 ? 'Replaced' : 'Added'} test "${test.name}" in apis/${found.file}`);
  });

tool('remove_test', 'Remove a test', 'Delete one test (by exact name) from an API definition.', { api: z.string(), test: z.string() }, { ...WRITE_DEFS, destructiveHint: true }, async ({ api, test }) => {
  const found = findApi(loadApis(), api);
  if (!found?.def) return text(`API "${api}" not found or unreadable`, true);
  const before = found.def.tests.length;
  found.def.tests = found.def.tests.filter((t) => t.name !== test);
  if (found.def.tests.length === before) return text(`No test named "${test}" in ${found.def.name}`, true);
  saveApi(found.def, { overwrite: true, file: found.file });
  return text(`Removed "${test}" from apis/${found.file}`);
});

// ---------- run tools ----------
tool('run_api', 'Run APIs', 'Run one or more APIs (their dependsOn prerequisites run first; the token generation always runs first) and write reports. Sends REAL requests to the configured environment. Returns a digest: regressions, errors, report path. Prefer this over run_suite: the full suite takes 12-15 minutes.',
  { apis: z.array(z.string()).min(1).describe('API names or file names'), ...runOpts }, SEND_REQUESTS, async ({ apis, ...o }) => runAndReport({ apis, ...o }));

tool('run_suite', 'Run the whole suite', 'Run every API in order and write reports. Sends REAL requests (creates, edits and deletes data) to the configured environment; takes 12-15 minutes, so only when the user asks for the full suite.',
  runOpts, SEND_REQUESTS, async (o) => runAndReport(o));

tool('control_run', 'Pause, resume or stop a run', 'Pause, resume or stop a run that is executing (default: the one running now, also one started from the viewer or a terminal). It takes effect between two tests; a stopped run keeps the results so far (status stopped).',
  { command: z.enum(['pause', 'resume', 'stop']), run: z.string().optional().describe('Run id (default: the run that is executing)') }, WRITE_DEFS, async ({ command, run }) => {
    const id = run ?? listRuns().find((r) => ['running', 'paused'].includes(r.status))?.id;
    if (!id) return text('No run is executing.', true);
    writeControl(path.join(REPORTS_DIR, id), command);
    return text({ run: id, command, note: 'takes effect before the next test; follow it with run_status' });
  });

await server.connect(new StdioServerTransport());
