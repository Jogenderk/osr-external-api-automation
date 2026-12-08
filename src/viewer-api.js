// What the run viewer can DO besides reading: list what can be run, preview a selection, start a run, pause / resume / stop it, rename it.
// No HTTP in here (ui-server.js wraps it), so it is easy to test. A run is always a separate `node src/cli.js run` process writing its
// folder under reports/, so closing or restarting the viewer never touches a run that is executing.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, REPORTS_DIR } from './paths.js';
import { loadApis, loadConfig } from './store.js';
import { planRun, scenarioOf, defaultRunName, suiteLatest } from './runner.js';
import { listRuns, readLive, readRun, renameRun, deleteRuns, MAX_DELETE, runFile, liveFile, allocateRunId } from './runs.js';
import { forgetRuns } from './baseline.js';
import { writeControl } from './control.js';
import { writeJsonAtomic } from './live.js';
import { SCENARIOS, cleanRunName, readRunInfo } from './names.js';
import { configuredGroups, resolveGroup, groupsConflict } from './groups.js';
import { applicableTests } from './when.js';
import { resolveAssertions, withRelease, assertionSets, savedDefault, saveDefault } from './assertion-sets.js';
import { isProduction, labelOf, cmEnabledOf } from './environments.js';
import { parseVersionChoice, countVersions, versionOf, compareVersions, versionRole } from './versions.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
const ACTIVE = ['running', 'paused'];

/**
 * Every run that is executing right now (also one started from a terminal): { id, name, status, groups }. Runs of different API groups may execute
 * at the same time; `groups` says which ones a run touches ([] = unknown, such a run blocks every other run).
 */
export function activeRuns() {
  return listRuns().filter((x) => ACTIVE.includes(x.status)).map((r) => ({ id: r.id, name: r.name, status: r.status, groups: r.groups ?? [] }));
}

/** The first run that is executing, or null (kept for callers that only need to know whether anything runs). */
export function activeRun() {
  const r = activeRuns()[0];
  return r ? { id: r.id, name: r.name, status: r.status } : null;
}

// Runs that are being launched right now: they are not visible in reports/ yet, so a second start (a double click) must see them too.
const launching = [];

/** The assertion set a request asks for (undefined = not asked: the saved default, else the environment's release, else standard). A name that does not exist is a 400. */
function cleanAssertions(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 40) throw httpError(400, 'assertions must be the name of an assertion set (standard, 2026.09, ...)');
  return value;
}
function resolveFor(config, envName, asked) {
  try { return resolveAssertions({ asked, config, envCfg: config.environments[envName] }); } catch (e) { throw httpError(400, e.message); }
}
/** The assertion sets for the dropdown: every set with the number of tests that have their own expectations in it, the saved default, and the set each environment uses when nothing is chosen. */
function assertionsInfo(config, everything, selected) {
  return {
    sets: assertionSets(config, everything), saved: savedDefault(config) ?? null, ...(selected ? { selected: selected.set } : {}),
    byEnv: Object.fromEntries(Object.keys(config.environments).map((n) => [n, resolveAssertions({ config, envCfg: config.environments[n] }).set])),
  };
}

/**
 * Everything the run dialog needs: environments, the pre-test, the API groups, and every API with its test counts.
 * `env` and `assertions` (both optional) say for which environment and which assertion set the counts are worked out: a test whose expectation in a release is a success counts as
 * positive there, one that expects an error as negative, so the numbers follow the set. Without them: the default environment and its default set.
 */
export function getCatalog({ env, assertions } = {}) {
  const config = loadConfig();
  const envName = env ?? config.defaultEnv;
  if (!config.environments[envName]) throw httpError(400, `Unknown environment "${envName}". Available: ${Object.keys(config.environments).join(', ')}`);
  const chosen = resolveFor(config, envName, cleanAssertions(assertions));
  const vars = withRelease(config.environments[envName].vars, chosen);
  const everything = loadApis();
  const apis = everything.map((e) => {
    const tests = applicableTests(e.def, vars);   // the tests that run in this environment with this set (a test with `when` for another kind of tenant is not counted)
    const name = e.def?.name ?? e.file;
    return {
      name, file: e.file, order: e.def?.order ?? 1000, tags: e.def?.tags ?? [], dependsOn: e.def?.dependsOn ?? [], description: e.def?.description ?? '',
      tests: tests.length, positive: tests.filter((t) => scenarioOf(t) === 'positive').length, negative: tests.filter((t) => scenarioOf(t) === 'negative').length,
      skipped: tests.filter((t) => t.skip).length, valid: e.errors.length === 0, errors: e.errors, preTest: name === config.tokenRefresh?.api,
      versions: name === config.tokenRefresh?.api ? {} : countVersions(tests),   // { v1: 12, v3: 4 }: the token pre-test belongs to no version
    };
  });
  // a group with no API of its own (the token pre-test is shared by every group) cannot be run yet: apis = 0 says so
  const groups = configuredGroups(config).map((g) => {
    const own = apis.filter((a) => !a.preTest && a.tags.includes(g.tag));
    return { ...g, apis: own.length, tests: own.reduce((n, a) => n + a.tests, 0), positive: own.reduce((n, a) => n + a.positive, 0), negative: own.reduce((n, a) => n + a.negative, 0) };
  });
  return {
    defaultEnv: config.defaultEnv,
    environments: Object.entries(config.environments).map(([name, v]) => ({ name, label: labelOf(name, v), baseUrl: v.baseUrl, isDefault: name === config.defaultEnv, production: isProduction(name, config), cmEnabled: cmEnabledOf(v) })),
    preTest: config.tokenRefresh ?? null, scenarios: SCENARIOS, groups, apis, active: activeRun(), activeRuns: activeRuns(), assertions: assertionsInfo(config, everything, chosen),
    versions: mergeVersionCounts(apis.filter((a) => !a.preTest).map((a) => a.versions)),   // [{ version, tests }] of the whole suite, lowest first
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

/** [{ v1: 3 }, { v1: 1, v2: 2 }] -> [{ version: 'v1', tests: 4 }, { version: 'v2', tests: 2 }] (lowest version first). */
function mergeVersionCounts(list) {
  const sum = {};
  for (const counts of list) for (const [v, n] of Object.entries(counts ?? {})) sum[v] = (sum[v] ?? 0) + n;
  return Object.keys(sum).sort(compareVersions).map((version) => ({ version, tests: sum[version] }));
}

/** The versions a request asks for: "latest" (the newest version of every call), a list ("v1", "V2", 3) or "v1,v2"; nothing = every version. A bad value is a 400. */
function cleanVersionList(value) {
  try { return parseVersionChoice(value); } catch (e) { throw httpError(400, e.message); }
}

function cleanApis(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 200 || value.some((v) => typeof v !== 'string' || !v || v.length > 200)) throw httpError(400, 'apis must be a list of API names');
  return [...new Set(value)];
}

/** The groups to run, asked for as a list of tags or names: 1-10 strings, no repeats. */
function cleanGroups(value) {
  if (!Array.isArray(value) || !value.length || value.length > 10 || value.some((v) => typeof v !== 'string' || !v.trim() || v.length > 100)) throw httpError(400, 'groups must be a list of 1-10 group tags');
  return [...new Set(value.map((v) => v.trim()))];
}
const cleanGroup = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 100) throw httpError(400, 'group must be a group tag');
  return v;
};

function previewOne({ asked, scenario, env, group, versions, assertions }) {
  let p;
  // dependencies undefined = the engine decides: 'full', or 'setup' for the on-demand Smoke Suite
  try { p = planRun({ apis: asked, scenario, env, group, versions, assertions, dependencies: asked.length ? 'setup' : undefined }); } catch (e) { throw httpError(400, e.message); }
  const known = knownResults();
  let estimateMs = 0;
  const delayMs = Number(loadConfig().settings?.delayBetweenTestsMs) || 0;
  for (const entry of p.selected) {
    if (entry.errors.length) continue;
    for (const { test } of p.testsFor(entry)) estimateMs += (known.get(`${entry.def.name}::${test.name}`)?.durationMs ?? 1500) + delayMs;   // the pause after every test (settings.delayBetweenTestsMs) is part of the run time
  }
  return {
    name: defaultRunName(p, { apis: asked }), fullRun: !asked.length && !p.group, group: p.group ?? null, groups: p.groups, scenario: p.scenario, env: p.envName, envLabel: labelOf(p.envName, p.envCfg), cmEnabled: cmEnabledOf(p.envCfg), baseUrl: p.envCfg.baseUrl,
    production: isProduction(p.envName, loadConfig()), plan: p.plan, total: p.total, setupTotal: p.setupTotal, estimateMs: Math.round(estimateMs),
    versions: p.versions,   // { available: [{ version, tests }], chosen: null (every version) | ['v1', ...], latest: only the newest version of every call, lowerTests: what 'latest' leaves out }
    assertions: p.assertions,   // { set, release, source }: the expectations that would judge the run (the counts above already follow them)
  };
}

/**
 * What a selection would run (nothing is sent): the suggested name, the APIs with their test counts, the total and an estimate.
 * `group` = one API group as a run of its own. `groups` = several groups, each its own run, executing at the same time: the answer then also has
 * `runs` (one preview per group) and its estimate is the slowest group, not the sum.
 */
export function previewPlan({ apis, scenario = 'all', env, group, groups, versions, assertions } = {}) {
  const asked = cleanApis(apis);
  const set = cleanAssertions(assertions);
  const one = cleanGroup(group);
  const wantedVersions = cleanVersionList(versions);
  if ((one || groups !== undefined) && asked.length) throw httpError(400, 'Choose APIs or groups, not both');
  if (groups === undefined) return previewOne({ asked, scenario, env, group: one, versions: wantedVersions, assertions: set });
  const runs = cleanGroups(groups).map((g) => previewOne({ asked: [], scenario, env, group: g, versions: wantedVersions, assertions: set }));
  const first = runs[0];
  return {
    ...first, parallel: runs.length > 1, runs, group: null, fullRun: false, groups: [...new Set(runs.flatMap((r) => r.groups))],
    name: runs.length === 1 ? first.name : runs.map((r) => r.group.name).join(' + '), plan: runs.flatMap((r) => r.plan), total: runs.reduce((n, r) => n + r.total, 0),
    setupTotal: runs.reduce((n, r) => n + r.setupTotal, 0), estimateMs: Math.max(...runs.map((r) => r.estimateMs)),
    versions: {   // every group's versions together; a limit (chosen / latest) is there when any of the runs is limited
      available: mergeVersionCounts(runs.map((r) => Object.fromEntries(r.versions.available.map((v) => [v.version, v.tests])))),
      chosen: runs.some((r) => r.versions.chosen) && Array.isArray(wantedVersions) ? wantedVersions : null,
      latest: runs.some((r) => r.versions.latest), lowerTests: runs.reduce((n, r) => n + r.versions.lowerTests, 0),
    },
  };
}

const groupNames = (tags) => { const all = configuredGroups(loadConfig()); return tags.map((t) => all.find((g) => g.tag === t)?.name ?? t); };

/**
 * Checks a start request and plans it. Throws 400 (bad request / nothing to run) or 409 (a run that touches one of the same API groups is executing or
 * being launched). Runs of DIFFERENT groups do not block each other. On success the run is registered as "being launched": call release() when done.
 */
function prepareRun(body = {}) {
  const asked = cleanApis(body.apis);
  const scenario = body.scenario ?? 'all';
  const config = loadConfig();
  const envName = body.env ?? config.defaultEnv;
  if (isProduction(envName, config) && body.confirmEnv !== envName) throw httpError(400, `"${envName}" looks like a production environment: confirm it by sending confirmEnv: "${envName}"`);
  const group = cleanGroup(body.group);
  if (group && asked.length) throw httpError(400, 'Choose APIs or a group, not both');
  const versions = cleanVersionList(body.versions);
  const assertions = cleanAssertions(body.assertions);

  const full = !asked.length;
  let p;
  try { p = planRun({ apis: asked, scenario, env: envName, group, versions, assertions, dependencies: asked.length ? 'setup' : undefined }); } catch (e) { throw httpError(400, e.message); }
  if (!p.total) throw httpError(400, 'Nothing to run: this selection contains no tests');
  let name = null;
  if (body.name !== undefined && body.name !== null && String(body.name).trim() !== '') {
    try { name = cleanRunName(body.name); } catch (e) { throw httpError(400, e.message); }
  }

  const blocking = [...activeRuns(), ...launching].find((r) => groupsConflict(r.groups, p.groups));
  if (blocking) {
    if (!blocking.id) throw httpError(409, 'A run that uses the same API group is being started: try again in a moment');
    const shared = p.groups.filter((g) => blocking.groups.includes(g));
    throw httpError(409, `"${blocking.name}" is already ${blocking.status}${shared.length ? ` and uses the same API group (${groupNames(shared).join(', ')})` : ''}: wait for it to finish or stop it first`, { id: blocking.id });
  }
  const slot = { groups: p.groups };
  launching.push(slot);
  return { asked, scenario, envName, full, p, name, release: () => { const i = launching.indexOf(slot); if (i >= 0) launching.splice(i, 1); } };
}

/** Starts the planned run in its own process and resolves once it is visible in reports/ (so the viewer can follow it at once). */
async function launchRun({ asked, scenario, envName, full, p, name }) {
  const id = allocateRunId();
  const dir = path.join(REPORTS_DIR, id);
  const logFd = fs.openSync(path.join(dir, 'run.log'), 'a');
  const args = [path.join(ROOT, 'src', 'cli.js'), 'run', '--out', dir, '--quiet', '--scenario', scenario, '--deps', p.dependencies, '--env', envName];   // what the plan resolved: the same as the engine would choose
  if (isProduction(envName, loadConfig())) args.push('--confirm-env', envName);   // prepareRun has already checked that the name was typed in the viewer
  args.push('--assertions', p.assertions.set);                                  // what the plan resolved (the choice, the saved default or the environment's release): the process judges by exactly that set
  if (name) args.push('--name', name);
  if (p.group) args.push('--group', p.group.tag);
  if (p.versions.latest) args.push('--versions', 'latest');                          // only when it limits the run: the plan already knows
  else if (p.versions.chosen) args.push('--versions', p.versions.chosen.join(','));
  for (const a of asked) args.push('--api', a);
  const child = spawn(process.execPath, args, { cwd: ROOT, detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true, env: process.env });
  let exited = null;
  child.on('exit', (code) => { exited = code ?? -1; });
  child.on('error', () => { exited = -1; });
  child.unref();
  fs.closeSync(logFd);

  for (let i = 0; i < 100; i++) { // up to 15 s for the engine to write live.json and results.json
    if (fs.existsSync(liveFile(id)) && fs.existsSync(runFile(id))) {
      return { id, name: readRunInfo(dir)?.name ?? name, env: envName, total: p.total, setupTotal: p.setupTotal, groups: p.groups, assertions: p.assertions.set, ...(p.versions.latest ? { versions: 'latest' } : p.versions.chosen ? { versions: p.versions.chosen } : {}), ...(p.group ? { group: p.group.tag } : {}) };
    }
    if (exited !== null) break;
    await sleep(150);
  }
  let tail = '';
  try { tail = fs.readFileSync(path.join(dir, 'run.log'), 'utf8').trim().slice(-800); } catch { /* no log */ }
  if (exited !== null) fs.rmSync(dir, { recursive: true, force: true }); // it never ran: leave no half run behind
  throw httpError(500, exited === null ? 'The run did not start within 15 seconds' : `The run could not start: ${tail || `exit code ${exited}`}`);
}

/** Starts one run (everything, the chosen APIs, or one API group) and resolves once it is visible in reports/. */
export async function startRun(body = {}) {
  const prepared = prepareRun(body);
  try { return await launchRun(prepared); } finally { prepared.release(); }
}

/**
 * Starts SEVERAL API groups, each as its own run, all at the same moment (body.groups = tags or names). Every group is checked before any process
 * starts, so a group that cannot run (a run of it is executing, no APIs yet) starts nothing. A name typed by the user is put in front of each group's name.
 * Resolves { runs: [...] }; if one launch fails after another has begun, the error carries `extra.started` with the runs that did start.
 */
export async function startRuns(body = {}) {
  const config = loadConfig();
  const wanted = cleanGroups(body.groups);
  const typed = body.name !== undefined && body.name !== null && String(body.name).trim() !== '' ? String(body.name).trim() : null;
  const prepared = [];
  try {
    for (const key of wanted) {
      let group;
      try { group = resolveGroup(config, key); } catch (e) { throw httpError(400, e.message); }
      prepared.push(prepareRun({ ...body, groups: undefined, apis: undefined, group: group.tag, name: typed ? (wanted.length > 1 ? `${typed} · ${group.name}` : typed) : undefined }));
    }
  } catch (e) { prepared.forEach((x) => x.release()); throw e; }
  const settled = await Promise.allSettled(prepared.map(async (x) => { try { return await launchRun(x); } finally { x.release(); } }));
  const runs = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed) throw httpError(failed.reason?.status ?? 500, failed.reason?.message ?? 'A run could not start', { started: runs });
  return { runs };
}

/**
 * Saves the assertion set that a run uses when it is not told one (the viewer's "Set as default"): a set id (standard, 2026.09, ...), or null to go back to "each environment
 * as configured". Answers the same `assertions` block as the catalog, so the page can redraw. A name that does not exist is a 400.
 */
export function setDefaultAssertions(value) {
  const config = loadConfig();
  if (value !== undefined && value !== null && value !== '' && (typeof value !== 'string' || value.length > 40)) throw httpError(400, 'value must be the name of an assertion set, or null to clear the default');
  try { saveDefault(value, config); } catch (e) { throw httpError(400, e.message); }
  return assertionsInfo(config, loadApis());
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

/**
 * Deletes saved runs the user chose (the run history of the viewer): { ids: [...] } -> { deleted: [ids], skipped: [{ id, reason }] }.
 * A run that executes is skipped, never deleted; what "slower than the previous run" compares with forgets the deleted runs.
 */
export function deleteRunsApi(ids) {
  if (!Array.isArray(ids) || !ids.length) throw httpError(400, 'ids must be a list with at least one run id');
  if (ids.length > MAX_DELETE) throw httpError(400, `at most ${MAX_DELETE} runs can be deleted at once`);
  const result = deleteRuns(ids);
  forgetRuns(result.deleted);
  return result;
}

const keysOf = (x) => (x && typeof x === 'object' ? Object.keys(x) : []);

/**
 * The API groups of the APIs tab, in tab order: config.groups = [{ tag, name }]. An API belongs to a group when it carries the group's tag
 * (a group without APIs is a blank tab, waiting for its first API).
 */
export function getApiGroups() {
  return configuredGroups(loadConfig());
}

/** Every API with its tests in a form the APIs tab can show (nothing is sent anywhere): definition summary + the last result of each test. */
export function getApiDetails() {
  const config = loadConfig();
  const known = knownResults();
  const everything = loadApis();
  const latest = suiteLatest(everything, config.environments[config.defaultEnv]?.vars, config.tokenRefresh?.api ? everything.find((x) => x.def?.name === config.tokenRefresh.api)?.file : undefined);
  return everything.map((e) => {
    const def = e.def ?? {};
    const name = def.name ?? e.file;
    const preTest = name === config.tokenRefresh?.api;   // the token call belongs to no version
    const tests = (def.tests ?? []).map((t, i) => {
      const last = known.get(`${name}::${t.name}`);
      return {
        index: i + 1, name: t.name, description: t.description ?? '', method: String(t.method ?? '').toUpperCase(), path: t.path ?? t.url ?? '',
        scenario: scenarioOf(t), version: preTest ? null : versionOf(t), lower: !preTest && versionRole(t, latest) === 'lower', only: !preTest && versionRole(t, latest) === 'only', expectStatus: t.expect?.status ?? null, issue: t.issue ?? null, skip: t.skip ? String(t.skip) : null, when: t.when ?? null,
        extracts: keysOf(t.extract), setsVars: keysOf(t.setVars), poll: Boolean(t.poll), retries: t.retries ?? null, auth: t.auth === 'none' ? 'none' : undefined,
        last: last ? { status: last.status, durationMs: last.durationMs, runId: last.runId } : null,
      };
    });
    return {
      name, file: e.file, order: def.order ?? 1000, tags: def.tags ?? [], dependsOn: def.dependsOn ?? [], description: def.description ?? '',
      auth: typeof def.auth === 'string' ? def.auth : def.auth?.type ?? null, setsVars: keysOf(def.setVars), preTest: name === config.tokenRefresh?.api,
      valid: e.errors.length === 0, errors: e.errors, tests,
      counts: { total: tests.length, positive: tests.filter((t) => t.scenario === 'positive').length, negative: tests.filter((t) => t.scenario === 'negative').length, skipped: tests.filter((t) => t.skip).length, withIssue: tests.filter((t) => t.issue).length,
        latest: tests.filter((t) => t.version && !t.lower && !t.only).length, lower: tests.filter((t) => t.lower).length, only: tests.filter((t) => t.only).length },   // tests of the newest version of their call / of an older version / of a call with one version only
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
