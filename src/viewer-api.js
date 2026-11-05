// What the run viewer can DO besides reading: list what can be run, preview a selection, start a run, pause / resume / stop it, rename it.
// No HTTP in here (ui-server.js wraps it), so it is easy to test. A run is always a separate `node src/cli.js run` process writing its
// folder under reports/, so closing or restarting the viewer never touches a run that is executing.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, REPORTS_DIR } from './paths.js';
import { loadApis, loadConfig } from './store.js';
import { planRun, scenarioOf, defaultRunName } from './runner.js';
import { listRuns, readLive, readRun, renameRun, runFile, liveFile } from './runs.js';
import { writeControl } from './control.js';
import { writeJsonAtomic } from './live.js';
import { SCENARIOS, cleanRunName, readRunInfo } from './names.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
const isProduction = (envName) => /prod/i.test(envName);
const ACTIVE = ['running', 'paused'];

/** The run that is executing right now (also one started from a terminal), or null. Only one run at a time. */
export function activeRun() {
  const r = listRuns().find((x) => ACTIVE.includes(x.status));
  return r ? { id: r.id, name: r.name, status: r.status } : null;
}

/** Everything the run dialog needs: environments, the pre-test, and every API with its test counts. */
export function getCatalog() {
  const config = loadConfig();
  const apis = loadApis().map((e) => {
    const tests = e.def?.tests ?? [];
    const name = e.def?.name ?? e.file;
    return {
      name, file: e.file, order: e.def?.order ?? 1000, tags: e.def?.tags ?? [], dependsOn: e.def?.dependsOn ?? [], description: e.def?.description ?? '',
      tests: tests.length, positive: tests.filter((t) => scenarioOf(t) === 'positive').length, negative: tests.filter((t) => scenarioOf(t) === 'negative').length,
      skipped: tests.filter((t) => t.skip).length, valid: e.errors.length === 0, errors: e.errors, preTest: name === config.tokenRefresh?.api,
    };
  });
  return {
    defaultEnv: config.defaultEnv,
    environments: Object.entries(config.environments).map(([name, v]) => ({ name, baseUrl: v.baseUrl, isDefault: name === config.defaultEnv, production: isProduction(name) })),
    preTest: config.tokenRefresh ?? null, scenarios: SCENARIOS, apis, active: activeRun(),
  };
}

// ---- what the same tests did in recent finished runs: the estimate uses the durations, the APIs tab shows the last result ----
let recent = { key: '', map: new Map() };
function knownResults() {
  const finished = listRuns().filter((r) => r.status === 'finished').slice(0, 8);
  const key = finished.map((r) => r.id).join(',');
  if (key === recent.key) return recent.map;
  const map = new Map();
  for (const r of [...finished].reverse()) { // oldest first, so the newest run wins
    const run = readRun(r.id);
    for (const a of run?.apis ?? []) for (const t of a.tests) map.set(`${a.name}::${t.name}`, { status: t.status, durationMs: t.durationMs ?? 0, runId: r.id, setup: Boolean(t.setup) });
  }
  recent = { key, map };
  return map;
}

function cleanApis(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 200 || value.some((v) => typeof v !== 'string' || !v || v.length > 200)) throw httpError(400, 'apis must be a list of API names');
  return [...new Set(value)];
}

/** What a selection would run (nothing is sent): the suggested name, the APIs with their test counts, the total and an estimate. */
export function previewPlan({ apis, scenario = 'all', env } = {}) {
  const asked = cleanApis(apis);
  let p;
  try { p = planRun({ apis: asked, scenario, env, dependencies: asked.length ? 'setup' : 'full' }); } catch (e) { throw httpError(400, e.message); }
  const known = knownResults();
  let estimateMs = 0;
  for (const entry of p.selected) {
    if (entry.errors.length) continue;
    for (const { test } of p.testsFor(entry)) estimateMs += known.get(`${entry.def.name}::${test.name}`)?.durationMs ?? 1500;
  }
  return {
    name: defaultRunName(p, { apis: asked }), fullRun: !asked.length, scenario: p.scenario, env: p.envName, baseUrl: p.envCfg.baseUrl,
    production: isProduction(p.envName), plan: p.plan, total: p.total, setupTotal: p.setupTotal, estimateMs: Math.round(estimateMs),
  };
}

/** Starts a run in its own process and resolves once the run is visible in reports/ (so the viewer can follow it at once). */
export async function startRun(body = {}) {
  const asked = cleanApis(body.apis);
  const scenario = body.scenario ?? 'all';
  const config = loadConfig();
  const envName = body.env ?? config.defaultEnv;
  if (isProduction(envName) && body.confirmEnv !== envName) throw httpError(400, `"${envName}" looks like a production environment: confirm it by sending confirmEnv: "${envName}"`);
  const active = activeRun();
  if (active) throw httpError(409, `"${active.name}" is already ${active.status}: wait for it to finish or stop it first`, { id: active.id });

  const full = !asked.length;
  let p;
  try { p = planRun({ apis: asked, scenario, env: envName, dependencies: full ? 'full' : 'setup' }); } catch (e) { throw httpError(400, e.message); }
  if (!p.total) throw httpError(400, 'Nothing to run: this selection contains no tests');
  let name = null;
  if (body.name !== undefined && body.name !== null && String(body.name).trim() !== '') {
    try { name = cleanRunName(body.name); } catch (e) { throw httpError(400, e.message); }
  }

  const id = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(REPORTS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const logFd = fs.openSync(path.join(dir, 'run.log'), 'a');
  const args = [path.join(ROOT, 'src', 'cli.js'), 'run', '--out', dir, '--quiet', '--scenario', scenario, '--deps', full ? 'full' : 'setup', '--env', envName];
  if (name) args.push('--name', name);
  for (const a of asked) args.push('--api', a);
  const child = spawn(process.execPath, args, { cwd: ROOT, detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true, env: process.env });
  let exited = null;
  child.on('exit', (code) => { exited = code ?? -1; });
  child.on('error', () => { exited = -1; });
  child.unref();
  fs.closeSync(logFd);

  for (let i = 0; i < 100; i++) { // up to 15 s for the engine to write live.json and results.json
    if (fs.existsSync(liveFile(id)) && fs.existsSync(runFile(id))) {
      return { id, name: readRunInfo(dir)?.name ?? name, env: envName, total: p.total, setupTotal: p.setupTotal };
    }
    if (exited !== null) break;
    await sleep(150);
  }
  let tail = '';
  try { tail = fs.readFileSync(path.join(dir, 'run.log'), 'utf8').trim().slice(-800); } catch { /* no log */ }
  if (exited !== null) fs.rmSync(dir, { recursive: true, force: true }); // it never ran: leave no half run behind
  throw httpError(500, exited === null ? 'The run did not start within 15 seconds' : `The run could not start: ${tail || `exit code ${exited}`}`);
}

/** pause | resume | stop (graceful: takes effect between tests) | kill (ends the process at once; only for a run that does not react). */
export function controlRun(id, command) {
  const live = readLive(id);
  if (!live) throw httpError(404, 'This run is not executing (no live status).');
  if (!ACTIVE.includes(live.status)) throw httpError(409, `The run is ${live.status}: there is nothing to ${command}.`);
  const dir = path.join(REPORTS_DIR, id);
  if (command === 'kill') {
    if (!Number.isInteger(live.pid) || live.pid < 1) throw httpError(409, 'The run did not report its process id.');
    try { process.kill(live.pid); } catch (e) { if (e.code !== 'ESRCH') throw httpError(500, `Could not end the process: ${e.message}`); }
    // the process cannot say it was stopped: do it for it, so the viewer shows "Stopped" now and not "Interrupted" a minute later
    writeJsonAtomic(liveFile(id), { ...live, status: 'stopped', error: 'Stopped (forced)', updatedAt: new Date().toISOString(), current: null });
    try {
      const run = JSON.parse(fs.readFileSync(runFile(id), 'utf8'));
      run.meta.status = 'stopped';
      writeJsonAtomic(runFile(id), run);
    } catch { /* partial results unreadable: the live status is enough */ }
    return { id, command, status: 'stopped' };
  }
  if (!['pause', 'resume', 'stop'].includes(command)) throw httpError(400, 'command must be pause, resume, stop or kill');
  writeControl(dir, command);
  return { id, command };
}

export function renameRunApi(id, name) {
  try { return { id, name: renameRun(id, name) }; } catch (e) { throw httpError(e.message === 'run not found' ? 404 : 400, e.message); }
}

const keysOf = (x) => (x && typeof x === 'object' ? Object.keys(x) : []);

/**
 * The API groups of the APIs tab, in tab order: config.groups = [{ tag, name }]. An API belongs to a group when it carries the group's tag
 * (a group without APIs is a blank tab, waiting for its first API).
 */
export function getApiGroups() {
  const groups = loadConfig().groups;
  if (!Array.isArray(groups)) return [];
  const seen = new Set();
  return groups.filter((g) => g && typeof g.tag === 'string' && g.tag.trim() && typeof g.name === 'string' && g.name.trim() && !seen.has(g.tag) && seen.add(g.tag))
    .map((g) => ({ tag: g.tag.trim(), name: g.name.trim() }));
}

/** Every API with its tests in a form the APIs tab can show (nothing is sent anywhere): definition summary + the last result of each test. */
export function getApiDetails() {
  const config = loadConfig();
  const known = knownResults();
  return loadApis().map((e) => {
    const def = e.def ?? {};
    const name = def.name ?? e.file;
    const tests = (def.tests ?? []).map((t, i) => {
      const last = known.get(`${name}::${t.name}`);
      return {
        index: i + 1, name: t.name, description: t.description ?? '', method: String(t.method ?? '').toUpperCase(), path: t.path ?? t.url ?? '',
        scenario: scenarioOf(t), expectStatus: t.expect?.status ?? null, issue: t.issue ?? null, skip: t.skip ? String(t.skip) : null,
        extracts: keysOf(t.extract), setsVars: keysOf(t.setVars), poll: Boolean(t.poll), retries: t.retries ?? null, auth: t.auth === 'none' ? 'none' : undefined,
        last: last ? { status: last.status, durationMs: last.durationMs, runId: last.runId } : null,
      };
    });
    return {
      name, file: e.file, order: def.order ?? 1000, tags: def.tags ?? [], dependsOn: def.dependsOn ?? [], description: def.description ?? '',
      auth: typeof def.auth === 'string' ? def.auth : def.auth?.type ?? null, setsVars: keysOf(def.setVars), preTest: name === config.tokenRefresh?.api,
      valid: e.errors.length === 0, errors: e.errors, tests,
      counts: { total: tests.length, positive: tests.filter((t) => t.scenario === 'positive').length, negative: tests.filter((t) => t.scenario === 'negative').length, skipped: tests.filter((t) => t.skip).length, withIssue: tests.filter((t) => t.issue).length },
    };
  });
}

/** The complete definition file of one API (by its file name, e.g. accounts.json), exactly as stored. */
export function getApiDefinition(file) {
  const entry = loadApis().find((e) => e.file === file);
  if (!entry?.def) throw httpError(404, 'API definition not found');
  return entry.def;
}

// ---- samples: what a test really sent and received, taken from the recent runs (the APIs tab shows them to explain an API) ----
const SAMPLE_BODY_CHARS = 8000;
const SAMPLE_RUNS = 12;
const isTruncated = (b) => Boolean(b) && typeof b === 'object' && b._truncated === true;
/** A body for display: kept as it is when short, else { _truncated, originalChars, preview } (the format the reports use for a body they cut). */
export function capSampleBody(body, max = SAMPLE_BODY_CHARS) {
  if (body === undefined || body === null || body === '') return body;
  if (isTruncated(body)) return { _truncated: true, originalChars: body.originalChars ?? String(body.preview ?? '').length, preview: String(body.preview ?? '').slice(0, max) };
  const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  return text.length > max ? { _truncated: true, originalChars: text.length, preview: text.slice(0, max) } : body;
}
// One run file is parsed ONCE: its samples (apiName -> testName -> capped request/response) stay in memory for the newest runs only.
const runSamples = new Map();   // runId -> Map(apiName -> Map(testName -> sample))
function indexRunSamples(r) {
  let byApi = runSamples.get(r.id);
  if (byApi) return byApi;
  byApi = new Map();
  for (const a of readRun(r.id)?.apis ?? []) {
    const byTest = new Map();
    for (const t of a.tests ?? []) {
      if (!t.request || !t.response) continue;
      byTest.set(t.name, {
        runId: r.id, runName: r.name ?? r.id, at: r.startedAt ?? null, status: t.status, durationMs: t.durationMs ?? null, attempts: t.attempts ?? null,
        request: { ...t.request, body: capSampleBody(t.request.body) }, response: { ...t.response, body: capSampleBody(t.response.body) },
      });
    }
    byApi.set(a.name, byTest);
  }
  runSamples.set(r.id, byApi);
  return byApi;
}
const sampleRuns = () => {
  const runs = listRuns().filter((r) => r.status !== 'running').slice(0, SAMPLE_RUNS);
  const keep = new Set(runs.map((r) => r.id));
  for (const id of runSamples.keys()) if (!keep.has(id)) runSamples.delete(id);   // a run that left the newest ones (or was deleted) frees its memory
  return runs;
};
/** Index the newest runs in the background, one file per turn of the event loop, so the first APIs-tab request does not wait for it. */
export function warmSamples() {
  let todo;
  try { todo = sampleRuns().filter((r) => !runSamples.has(r.id)); } catch { return; }
  const next = () => { const r = todo.shift(); if (!r) return; try { indexRunSamples(r); } catch { /* an unreadable run is skipped */ } setImmediate(next); };
  setImmediate(next);
}
/**
 * For every test of one API: its latest real request and response (from the newest runs that executed it, bodies capped for display) and the request
 * template of the definition (what a test that no run has executed yet will send).
 */
export function getApiSamples(file) {
  const entry = loadApis().find((e) => e.file === file);
  if (!entry?.def) throw httpError(404, 'API definition not found');
  const def = entry.def, name = def.name ?? entry.file, tests = def.tests ?? [];
  const runs = sampleRuns();
  const found = new Map();
  for (const r of runs) {                                   // newest first: the first run that has a test wins
    if (found.size >= tests.length) break;
    for (const [testName, sample] of indexRunSamples(r).get(name) ?? []) if (!found.has(testName)) found.set(testName, sample);
  }
  return {
    api: name, file: entry.file, runsLooked: runs.length,
    samples: tests.map((t, i) => ({
      index: i + 1, test: t.name, scenario: scenarioOf(t), expectStatus: t.expect?.status ?? null,
      definition: { method: String(t.method ?? '').toUpperCase(), path: t.path ?? t.url ?? '', query: t.query ?? null, headers: t.headers ?? null, body: capSampleBody(t.body ?? t.form ?? (t.rawBody !== undefined ? t.rawBody : undefined)) ?? null },
      sample: found.get(t.name) ?? null,
    })),
  };
}
