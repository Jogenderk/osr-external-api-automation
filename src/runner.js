import './tls.js';
import path from 'node:path';
import { resolve } from './template.js';
import { executeTest, RunStopped } from './execute.js';
import { redactBody } from './redact.js';
import { LiveRun } from './live.js';
import { RunControl } from './control.js';
import { SCENARIOS, suggestRunName, cleanRunName, writeRunInfo } from './names.js';
import { REPORTS_DIR } from './paths.js';
import { loadApis, loadConfig, findApi, loadEnvFile } from './store.js';
import { resolveGroup, groupsOfPlan, standaloneTags } from './groups.js';
import { applicableTests } from './when.js';
import { resolveAssertions, withRelease } from './assertion-sets.js';
import { envFor, isProduction, productionRefusal, cmEnabledOf } from './environments.js';
import { loadBaseline, saveBaseline, slowerThanBefore, perfSettings, baselineKey } from './baseline.js';
import { versionOf, parseVersionChoice, compareVersions, latestIndex, versionRole, isLowerVersion, LATEST } from './versions.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NO_CONTROL = { gate: async () => 'run', stopped: false };

function pickBaseUrl(api, envName, envCfg, ctx) {
  const raw = api.baseUrls?.[envName] ?? api.baseUrl ?? envCfg.baseUrl;
  if (!raw) throw new Error(`No baseUrl for API "${api.name}" in env "${envName}" (set api.baseUrl, api.baseUrls.${envName} or config environments.${envName}.baseUrl)`);
  return String(resolve(raw, ctx)).replace(/\/+$/, '');
}

/**
 * "Latest" over the whole suite: Map(call -> highest version number any test uses for it), from every API except the token pre-test (it belongs to no version).
 * A test is the latest version of its call when its version is that number and the call has several versions; a call with ONE version has only that default version, which
 * is neither latest nor lower (src/versions.js: versionRole).
 */
export function suiteLatest(everything, envVars, preTestFile) {
  return latestIndex(everything.filter((e) => !e.errors.length && e.file !== preTestFile).flatMap((e) => applicableTests(e.def, envVars)));
}

/** positive = happy path, negative = expects an error response. Override per test with "scenario". */
export const scenarioOf = (test) => test.scenario
  ?? ([].concat(test.expect?.status ?? []).some((s) => s >= 400) ? 'negative' : 'positive');

/**
 * Runs one test (with retries). Result status: passed | failed | error | skipped.
 * A failure is ALWAYS a failure, in every run: the optional `issue` text of a test only documents the root cause, it never changes the status.
 */
async function runTest(api, test, ctx, baseUrl, settings, control, hooks = {}) {
  const result = { name: test.name, scenario: scenarioOf(test), status: 'passed', durationMs: 0, assertions: [], attempts: 0 };
  if (test.description) result.description = test.description;
  if (test.issue) result.issue = String(test.issue);
  if (test.skip) return { ...result, status: 'skipped', reason: typeof test.skip === 'string' ? test.skip : 'skip: true' };

  const maxAttempts = 1 + (test.retries ?? api.retries ?? settings.retries);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    result.attempts = attempt;
    const t0 = performance.now();
    try {
      const out = await executeTest(api, test, ctx, baseUrl, settings, { shouldStop: () => control.stopped, onPoll: hooks.onPoll });
      Object.assign(result, out, { error: undefined, extracted: redactBody(out.extracted) }); // ctx.vars below keeps the real values
      result.status = out.assertions.every((a) => a.pass) ? 'passed' : 'failed';
      result.overLimit = out.assertions.find((a) => a.warn)?.warn;   // over its maxTimeMs: a warning, the status above does not change
      Object.assign(ctx.vars, out.extracted); // kept even if a check failed: a slow response must not cascade into 'Unresolved variable' errors
    } catch (e) {
      if (e instanceof RunStopped) { // the user stopped the run while this test was polling: not a failure, just not finished
        Object.assign(result, { status: 'skipped', reason: 'Stopped by the user while this test was running', error: undefined });
        result.durationMs = Math.round(performance.now() - t0);
        break;
      }
      result.status = 'error';
      result.error = e.message;
      result.request = e.request ?? result.request;
      if (e.networkRetries) result.networkRetries = e.networkRetries;
    }
    result.durationMs = Math.round(performance.now() - t0);
    if (result.status === 'passed') break;
    if (attempt < maxAttempts) await sleep(500 * attempt);
  }
  return result;
}

/** Why a test failed, in one line: the error, or the checks that did not hold. */
const criticalWhy = (r) => r.error ?? (r.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.desc}: ${a.message}`).join('; ');

/** A positive test that stores values (extract / setVars): later tests need them. This is all a prerequisite API (token, entity, period) has to run. */
const producesValues = (t) => !t.skip && scenarioOf(t) === 'positive' && Boolean(t.extract || t.setVars);
/** A positive test marked `provides`: it leaves data or a state the dependent APIs use WITHOUT reading a variable (accounts they use by name, a period that must exist). */
const providesData = (t) => !t.skip && scenarioOf(t) === 'positive' && Boolean(t.provides);
/** The tests of a prerequisite API that can be setup steps: the ones that store values and the ones marked `provides`. */
const isSetupStep = (t) => producesValues(t) || providesData(t);
/**
 * A positive test that a negative test may need: one that stores values OR changes data (not a GET/HEAD). A negative "duplicate" or "already deleted"
 * test only means something after the create / delete ran. Pure verification reads are left out. Such steps run marked `setup` in a negative run.
 */
const changesState = (t) => producesValues(t) || (!t.skip && scenarioOf(t) === 'positive' && !['GET', 'HEAD'].includes(String(t.method).toUpperCase()));

/** The variable names ({{vars.NAME}}) that a piece of a definition reads. */
const VAR_REF = /\{\{\s*vars\.([^\s}.|]+)/g;
const varsRead = (value) => new Set([...JSON.stringify(value ?? null).matchAll(VAR_REF)].map((m) => m[1]));
/** What a test reads / writes. The prose fields (name, description, issue) are text, not requests. */
const testReads = ({ name, description, issue, ...request }) => varsRead(request);
const testWrites = (t) => [...Object.keys(t.extract ?? {}), ...Object.keys(t.setVars ?? {})];
/** What an API's own settings read (auth, headers, query, setVars, baseUrl...): every one of its tests, and its start, use them. */
const apiReads = ({ tests, name, description, tags, dependsOn, order, ...settings }) => varsRead(settings);

/**
 * Which setup steps of the prerequisite APIs a run really needs. A prerequisite runs only to provide values, so a step stays only when a variable
 * it stores is read by a later step that runs (a test of a requested API, or another step that stays) or by an API's own settings (the token in `auth`),
 * or when the step is marked `provides` (data / state the dependent APIs use without a variable, e.g. accounts used by name).
 * Anything else (a read-back that only checks a write the run skipped, a value nobody uses) is left out: it would fail or just cost time.
 * The pre-test (the token) always keeps its steps. Conservative on purpose: a variable read anywhere later keeps the step, even if another step stores it again.
 * apis: [{ entry, items: [{test, setup}], prerequisite, preTest }] in run order. Returns Map(file -> the items to run) for the prerequisite APIs.
 */
export function neededSetupSteps(apis, envHeaders) {
  const needed = varsRead(envHeaders);
  const result = new Map();
  for (const { entry, items, prerequisite, preTest } of [...apis].reverse()) {
    apiReads(entry.def ?? {}).forEach((v) => needed.add(v));
    const kept = [];
    for (const item of [...items].reverse()) {
      if (prerequisite && !preTest && !item.test.provides && !testWrites(item.test).some((v) => needed.has(v))) continue;
      kept.unshift(item);
      testReads(item.test).forEach((v) => needed.add(v));
    }
    if (prerequisite) result.set(entry.file, kept);
  }
  return result;
}

/**
 * What a run would execute, without sending anything (the viewer previews it before a run starts).
 * options: { env, apis, tags, group, test, scenario: all|positive|negative, versions: ['v1', 'v3'], dependencies: full|setup, assertions: 'standard'|'2026.09'|... }
 *  - assertions (src/assertion-sets.js): the set of expectations that judges the run; without it the saved default, else the environment's own release, else standard. It also
 *    decides the scenario of a test (a test whose release expectation is a 2xx is positive), so the counts of the plan follow it. `assertions` in the result says what was resolved.
 *  - versions (src/versions.js): only the tests of these API versions (the /v1/ /v2/ ... of the path, or the test's `version`); none = every version. Like a scenario
 *    it applies to the APIs that were asked for: a test of another version that stores values or changes data still runs, marked `setup`, because the
 *    chosen tests need what it creates. A test without a version, and the token pre-test, always run. `versions` in the result says what exists and what was chosen.
 *  - group (a tag or a name of config.groups): only the APIs of that group, e.g. the Template Entity APIs. The result says which groups the run touches
 *    (`groups`): runs of different groups may execute at the same time, runs that share a group may not.
 *  - The token-generation API (config.tokenRefresh.api) is the PRE-TEST: it is part of every run and runs first.
 *  - scenario applies to the APIs that were asked for (no `apis` = the full run). A negative run also executes the positive tests that store
 *    values or change data (marked `setup`): the negative tests need the token, entity, period and the created / deleted data to mean anything.
 *  - dependencies: the APIs a requested API dependsOn (transitively) run all their tests ("full", what the CLI does) or only their
 *    setup tests ("setup", what the viewer does, so a single API does not drag its whole prerequisite chain along).
 */
export function planRun(options = {}) {
  const config = loadConfig();
  const envName = options.env ?? process.env.API_ENV ?? config.defaultEnv;
  const envCfg = config.environments[envName];
  if (!envCfg) throw new Error(`Unknown environment "${envName}". Available: ${Object.keys(config.environments).join(', ')}`);
  const assertions = resolveAssertions({ asked: options.assertions, config, envCfg });   // throws for a set that does not exist
  const vars = withRelease(envCfg.vars, assertions);                                  // the environment's variables as THIS run sees them: `release` is the chosen set
  const scenario = options.scenario ?? 'all';
  if (!SCENARIOS.includes(scenario)) throw new Error(`Unknown scenario "${scenario}". Use: ${SCENARIOS.join(', ')}`);
  let dependencies = options.dependencies ?? 'full';
  if (!['full', 'setup'].includes(dependencies)) throw new Error(`Unknown dependencies mode "${dependencies}". Use: full, setup`);
  const askedVersions = parseVersionChoice(options.versions);   // null = every version, 'latest' = the newest version of every API call, or ['v1', 'v2']
  const askedLatest = askedVersions === LATEST;

  const group = options.group ? resolveGroup(config, options.group) : null;
  const everything = loadApis();
  // a full run leaves out the APIs of an on-demand group (the Smoke Suite: groups.js); naming APIs, tags or a group runs them
  const onDemand = standaloneTags(config);
  let selected = options.apis?.length || options.tags?.length || group ? everything : everything.filter((a) => a.def?.name === config.tokenRefresh?.api || !a.def?.tags?.some((t) => onDemand.includes(t)));   // (the token API also carries the smoke tag: it stays in every run)
  if (options.apis?.length) {
    selected = options.apis.map((k) => {
      const found = findApi(everything, k);
      if (!found) throw new Error(`API "${k}" not found. Run "list" to see available APIs.`);
      return found;
    });
  }
  if (options.tags?.length) {
    selected = selected.filter((a) => a.def?.tags?.some((t) => options.tags.includes(t)));
  }
  if (group) selected = selected.filter((a) => a.def?.tags?.includes(group.tag));
  // a run that asks only for on-demand (Smoke Suite) APIs runs just the SETUP steps of their prerequisites unless told otherwise: the smoke suite is positive only,
  // so the login contributes its one token test, not the wrong-secret and no-secret cases of the token API
  if (options.dependencies === undefined && selected.length && selected.every((a) => a.def?.tags?.some((t) => onDemand.includes(t)))) dependencies = 'setup';

  // Pull in prerequisite APIs (api.dependsOn, transitively) so a single API can run on its own, plus the pre-test.
  const requested = new Set(selected.map((a) => a.file));
  const included = new Set(requested);
  const addDeps = (entry) => {
    for (const name of entry.def?.dependsOn ?? []) {
      const dep = findApi(everything, name);
      if (!dep) throw new Error(`API "${entry.def.name}" depends on "${name}", which does not exist`);
      if (!included.has(dep.file)) { included.add(dep.file); addDeps(dep); }
    }
  };
  selected.forEach(addDeps);
  const preTest = config.tokenRefresh?.api ? findApi(everything, config.tokenRefresh.api) : null;
  if (preTest && !included.has(preTest.file)) { included.add(preTest.file); addDeps(preTest); }
  selected = everything.filter((a) => included.has(a.file));

  // --test narrows the APIs you asked for; the token pre-test belongs to no version (every run needs its token), so it is never narrowed by version
  const wanted = (t) => !options.test || t.name.toLowerCase().includes(options.test.toLowerCase());
  const versionedApi = (entry) => entry.file !== preTest?.file;
  const inScenario = (t) => scenario === 'all' || scenarioOf(t) === scenario;
  // the versions that exist in what was asked for (before the version choice narrows it), counted per scenario choice: what the version checkboxes show
  // "latest" = the highest version the SUITE has for the same call (method + path without the version): worked out over every API, so a test is latest whatever is selected
  const latest = suiteLatest(everything, vars, preTest?.file);
  const versionCounts = {};
  let lowerTests = 0;   // tests of the selection that are an older version of a call the suite also tests in a newer one
  for (const entry of selected) {
    if (entry.errors.length || !requested.has(entry.file) || !versionedApi(entry)) continue;
    for (const t of applicableTests(entry.def, vars).filter(wanted).filter(inScenario)) {
      const v = versionOf(t);
      if (!v) continue;
      versionCounts[v] = (versionCounts[v] ?? 0) + 1;
      if (isLowerVersion(t, latest)) lowerTests++;
    }
  }
  const availableVersions = Object.keys(versionCounts).sort(compareVersions);
  if (Array.isArray(askedVersions) && availableVersions.length && !askedVersions.some((v) => availableVersions.includes(v))) {
    throw new Error(`Nothing to run: no test of this selection uses ${askedVersions.join(', ')} (available: ${availableVersions.join(', ')})`);
  }
  // every version that exists chosen = no limit at all (the same run as without the choice, the same name); "latest" with no older version in the selection is no limit either
  const chosenVersions = Array.isArray(askedVersions) && availableVersions.some((v) => !askedVersions.includes(v)) ? askedVersions : null;
  const latestOnly = askedLatest && lowerTests > 0;
  // 'latest' leaves out only the LOWER versions: a call with ONE version (V1 only) has no newer and no older one, so it stays in the latest-versions run and, like everything,
  // in the run that includes the lower versions (a literal list of versions, --versions v1,v2, stays literal)
  const versionOk = (entry, t) => !versionedApi(entry) || !versionOf(t) || (latestOnly ? !isLowerVersion(t, latest) : !chosenVersions || chosenVersions.includes(versionOf(t)));

  /** The tests of one API that this run would execute before the unnecessary prerequisite steps are removed: [{ test, setup }]. */
  const candidatesFor = (entry) => {
    const tests = applicableTests(entry.def, vars);   // a test with `when` that does not fit this environment is not part of the run at all (src/when.js)
    if (!requested.has(entry.file)) {
      return dependencies === 'full' ? tests.map((test) => ({ test, setup: false })) : tests.filter(isSetupStep).map((test) => ({ test, setup: true }));
    }
    return tests.filter(wanted).flatMap((test) => {
      const okVersion = versionOk(entry, test);
      if (inScenario(test) && okVersion) return [{ test, setup: false }];
      // left out by the scenario (negative run) or by the version choice: a positive test that stores values or changes data still runs, as a setup step.
      // A generated lower-version copy (derivedFrom, src/derive.js) is never one: it repeats its source at another version, stores nothing and nobody needs it.
      return !test.derivedFrom && changesState(test) && ((scenario === 'negative' && !inScenario(test)) || !okVersion) ? [{ test, setup: true }] : [];
    });
  };
  // A prerequisite API runs only the setup steps whose values are read later (neededSetupSteps): no step runs "just in case".
  const prerequisiteItems = dependencies === 'setup'
    ? neededSetupSteps(selected.filter((e) => !e.errors.length).map((e) => ({ entry: e, items: candidatesFor(e), prerequisite: !requested.has(e.file), preTest: e.file === preTest?.file })), envCfg.headers)
    : new Map();
  /** The tests of one API that this run executes, in order: [{ test, setup }]. */
  const testsFor = (entry) => prerequisiteItems.get(entry.file) ?? candidatesFor(entry);
  const versionTally = (items, versioned, latestIdx) => {
    const roles = versioned ? items.map((i) => versionRole(i.test, latestIdx)) : [];
    const count = (role) => roles.filter((r) => r === role).length;
    return { latestTests: count('latest'), lowerTests: count('lower'), onlyTests: count('only') };
  };
  const plan = selected.map((e) => {
    const items = e.errors.length ? [] : testsFor(e);
    return {
      name: e.def?.name ?? e.file, file: e.file, total: items.length, setup: items.filter((i) => i.setup).length,
      // how many of the planned tests count as positive / negative (the viewer shows progress per scenario tab; positive + negative = total)
      positive: items.filter((i) => scenarioOf(i.test) === 'positive').length, negative: items.filter((i) => scenarioOf(i.test) === 'negative').length,
      tags: e.def?.tags ?? [],   // the viewer groups the APIs of a run by their group tag (Reporting Entity APIs, Template Entity APIs, ...), also those that have not started yet
      role: e.file === preTest?.file ? 'pre-test' : requested.has(e.file) ? 'selected' : 'dependency',
      ...versionTally(items, versionedApi(e), latest),   // latestTests / lowerTests / onlyTests: planned tests that are the newest / an older version of their call / the only version of it
    };
  });
  // a group run needs an API of its own: the token pre-test, which every group shares, is not a run
  if (group && !plan.some((a) => a.role !== 'pre-test' && a.total > 0)) {
    throw new Error(`Nothing to run: "${group.name}" has ${scenario === 'all' ? 'no APIs with tests yet' : `no ${scenario} tests`}`);
  }
  return {
    envName, envCfg, config, everything, selected, requested, testsFor, plan, scenario, dependencies, group, assertions,
    // versions: `available` = the versions that exist in what was asked for, with the number of tests of the chosen scenario (before the choice narrows it);
    // `chosen` = the versions that run (null = every version: nothing was asked, or every available version was); `latest` = only the newest version of every call runs,
    // `lowerTests` = how many tests of the selection are an older version of a call (what 'latest' leaves out)
    versions: { available: availableVersions.map((v) => ({ version: v, tests: versionCounts[v] })), chosen: chosenVersions, latest: latestOnly, lowerTests },
    latestIndex: latest, preTestFile: preTest?.file,
    groups: groupsOfPlan(plan, config),   // the groups this run touches (the token pre-test does not count)
    total: plan.reduce((n, a) => n + a.total, 0), setupTotal: plan.reduce((n, a) => n + a.setup, 0),
  };
}

/** The suggested name of a run: what was asked for (the APIs, the group, or "Full run"), the scenario, the environment and the start time. */
export function defaultRunName({ selected, requested, scenario, envName, group, versions, assertions }, options = {}, at = new Date()) {
  const fullRun = !options.apis?.length && !options.tags?.length;
  const byGroup = Boolean(group) && !options.apis?.length;   // "Template Entity APIs · All scenarios · sat · 5 Nov 14:25"
  const asked = selected.filter((e) => requested.has(e.file)).map((e) => e.def?.name ?? e.file);
  return suggestRunName({ apis: fullRun || byGroup ? [] : asked, scope: byGroup ? group.name : undefined, scenario, versions: versions?.latest ? LATEST : versions?.chosen ?? undefined, env: envName, at });
}

/**
 * Run the suite.
 * options: { env, apis: [names], tags: [tags], test: substring, scenario, dependencies, name, bail, onProgress, onStart, live, control }  (see planRun for the scope options)
 * Variables extracted by one test are shared with every later test (including other APIs).
 * live: false disables the live status files; { dir } writes them (and the final results.json) to that folder instead of reports/<timestamp>/.
 * Every run gets a name (options.name, else a suggestion) stored in run.json. A run with live files can be paused / stopped by writing
 * control.json in its folder (src/control.js); options.control replaces that (any object with gate() and stopped).
 */
export async function runSuite(options = {}) {
  loadEnvFile();
  const { envName, envCfg, config, everything, selected, requested, testsFor, plan, scenario, dependencies, group, groups, versions, assertions, latestIndex: latestIdx, preTestFile: tokenFile } = planRun(options);
  const settings = { reportBodyLimit: 200_000, ...config.settings, ...(options.bail !== undefined ? { bail: options.bail } : {}) };
  const log = options.onProgress ?? (() => {});

  // a run in a production environment must be confirmed by the caller (--confirm-env <key>, or the viewer where the name is typed); nothing is sent before that
  if (isProduction(envName, config) && options.confirmEnv !== envName) throw new Error(productionRefusal(envName));

  // env: what {{env.X}} reads. An environment with envPrefix signs in with its own client (APAC_OSR_CLIENT_ID for {{env.OSR_CLIENT_ID}}), see environments.js
  const ctx = { env: envFor(envCfg), vars: {}, config: envCfg.vars ?? {}, headers: envCfg.headers ?? {} };   // headers: sent with every request of this environment (see execute.js)

  // config.tokenRefresh = { api, test }: the token-generation test to re-run when a request reports an expired token.
  const refreshCfg = config.tokenRefresh;
  if (refreshCfg) {
    ctx.tokenRefreshApi = refreshCfg.api;
    ctx.refreshToken = async () => {
      const entry = findApi(everything, refreshCfg.api);
      const tokenTest = entry?.def?.tests?.find((x) => x.name === refreshCfg.test);
      if (!tokenTest) throw new Error(`tokenRefresh: test "${refreshCfg.test}" not found in API "${refreshCfg.api}" (see config/config.json)`);
      const out = await executeTest(entry.def, tokenTest, ctx, pickBaseUrl(entry.def, envName, envCfg, ctx), settings, { noRefresh: true });
      const failed = out.assertions.filter((a) => !a.pass);
      if (failed.length) throw new Error(`Token refresh failed: ${failed.map((a) => `${a.desc} (${a.message})`).join('; ')}`);
      Object.assign(ctx.vars, out.extracted); // e.g. vars.accessToken
    };
  }

  const started = new Date();
  const apiResults = [];
  // performance warnings: how long every test took the last time it passed in this environment (options.baseline === false switches it off for one run)
  const perf = perfSettings(settings);
  const baseline = options.baseline === false || !perf.enabled ? new Map() : loadBaseline(envName);
  const runName = options.name ? cleanRunName(options.name) : defaultRunName({ selected, requested, scenario, envName, group, versions, assertions }, options, started);

  const summarize = () => {
    const all = apiResults.flatMap((a) => a.tests);
    const count = (s) => all.filter((t) => t.status === s).length;
    return {
      apis: apiResults.length, total: all.length, passed: count('passed'), failed: count('failed'), errors: count('error'),
      skipped: count('skipped'),
      slower: all.filter((t) => t.perf || t.overLimit).length,   // performance WARNINGS, never a failure: clearly slower than the last time (src/baseline.js) or over its own time limit (maxTimeMs)
      setupErrors: apiResults.filter((a) => a.setupError).length,
    };
  };
  /** The result so far (status "running") or the final result (status "finished"). */
  const snapshot = (status) => ({
    meta: {
      schema: 2, status, env: envName, cmEnabled: cmEnabledOf(envCfg), baseUrl: envCfg.baseUrl, startedAt: started.toISOString(), updatedAt: new Date().toISOString(),
      durationMs: Date.now() - started.getTime(), name: runName, plan, groups, assertions,   // assertions: { set, release, source } = the expectations this run was judged by
      ...(critical ? { criticalStop: critical } : {}),
      filters: { apis: options.apis, tags: options.tags, test: options.test, scenario, dependencies, ...(versions.latest ? { versions: LATEST } : versions.chosen ? { versions: versions.chosen } : {}), ...(group ? { group: group.tag, groupName: group.name } : {}) },
    },
    summary: summarize(),
    apis: apiResults,
  });

  // a run started with --out <folder> is identified by that folder's name (the viewer chooses it before the process starts)
  const runId = options.live?.dir ? path.basename(options.live.dir) : started.toISOString().replace(/[:.]/g, '-');
  const live = options.live === false ? null : new LiveRun({
    dir: options.live?.dir ?? path.join(REPORTS_DIR, runId), id: runId, startedAt: started.toISOString(), env: envName, plan, snapshot,
  });
  const control = options.control ?? (live ? new RunControl(live.dir) : NO_CONTROL);
  const pauseHooks = { onPause: () => live?.pause(), onResume: () => live?.resume() };
  const preTestFile = plan.find((a) => a.role === 'pre-test')?.file;
  let preTestFailure = null;
  let critical = null;   // a test marked `critical` failed: the flow cannot go on without it, so the run ends right there (meta.criticalStop says which test and why)
  live?.begin();
  if (live) writeRunInfo(live.dir, { name: runName, auto: !options.name });
  options.onStart?.({ id: runId, name: runName, startedAt: started.toISOString(), env: envName, cmEnabled: cmEnabledOf(envCfg), plan, total: plan.reduce((n, a) => n + a.total, 0) });

  try {
    let stop = false;       // bail: stop after the first failure
    let stopped = false;    // the user stopped the run
    for (const entry of selected) {
      if (stop || stopped || critical) break;
      if (await control.gate(pauseHooks) === 'stop') { stopped = true; break; }
      const api = entry.def;
      const apiResult = {
        name: api?.name ?? entry.file, file: entry.file, tags: api?.tags ?? [], order: api?.order ?? 1000,
        ...(api?.description ? { description: api.description } : {}), ...(api?.dependsOn?.length ? { dependsOn: api.dependsOn } : {}),
        tests: [],
      };
      apiResults.push(apiResult);
      if (entry.errors.length) {
        apiResult.setupError = `Invalid definition: ${entry.errors.join('; ')}`;
        log({ type: 'api', api: apiResult });
        continue;
      }
      let baseUrl;
      try {
        baseUrl = pickBaseUrl(api, envName, envCfg, ctx);
        // api.setVars: globals generated once when the API starts (available to every test, and to later APIs)
        for (const [k, v] of Object.entries(api.setVars ?? {})) ctx.vars[k] = resolve(v, ctx);
      } catch (e) {
        apiResult.setupError = e.message;
        log({ type: 'api', api: apiResult });
        continue;
      }
      log({ type: 'api', api: apiResult });
      live?.apiStart();
      const apiStart = performance.now();
      for (const { test, setup } of testsFor(entry)) {
        if (await control.gate(pauseHooks) === 'stop') { stopped = true; break; }   // waits here while the run is paused
        live?.testStart(apiResult.name, test.name, scenarioOf(test));
        const r = await runTest(api, test, ctx, baseUrl, settings, control, { onPoll: (n, max) => live?.testPoll(n, max) });
        if (setup) r.setup = true;   // ran only because other tests need its values (negative run / prerequisite API)
        { const v = entry.file === tokenFile ? null : versionOf(test); if (v) { r.version = v; const role = versionRole(test, latestIdx); if (role === 'lower') r.lowerVersion = true; else if (role === 'only') r.onlyVersion = true; } }   // the viewer colours latest, lower and only versions differently
        if (r.status === 'passed') { const slow = slowerThanBefore(baseline.get(baselineKey(apiResult.name, test.name)), r.durationMs, perf); if (slow) r.perf = slow; }   // a warning, the test stays passed
        if (entry.file === preTestFile && test.extract && ['failed', 'error'].includes(r.status)) preTestFailure ??= { test: test.name, why: r.error ?? r.assertions.filter((a) => !a.pass).map((a) => a.message).join('; ') };
        apiResult.tests.push(r);
        live?.testDone(r);
        log({ type: 'test', api: apiResult, test: r });
        // a critical step (creating the reporting entity, the financial period...) that fails ends the run: everything after it needs what it creates, so the rest would only
        // fail in a cascade. Applies when the step runs as a setup step too. The run keeps the failed test as its result; nothing after it is run.
        if (test.critical && ['failed', 'error'].includes(r.status)) {
          critical = { api: apiResult.name, test: test.name, reason: String(test.critical), why: criticalWhy(r), status: r.status };
          break;
        }
        if (settings.bail && ['failed', 'error'].includes(r.status)) { stop = true; break; }
        if (settings.delayBetweenTestsMs) await sleep(settings.delayBetweenTestsMs);
      }
      apiResult.durationMs = Math.round(performance.now() - apiStart);
      // without the token (the pre-test) every other test would only report "Unresolved variable": say what is wrong and end the run
      if (preTestFailure && entry.file === preTestFile) throw new Error(`Pre-test failed - ${api.name} / ${preTestFailure.test}: ${preTestFailure.why}. Nothing else was run.`);
    }
    if (critical) critical.notRun = Math.max(0, plan.reduce((n, a) => n + a.total, 0) - apiResults.reduce((n, a) => n + a.tests.length, 0));   // planned tests that were never started
    const status = stopped || critical ? 'stopped' : 'finished';
    const result = snapshot(status);
    if (options.baseline !== false && perf.enabled) saveBaseline(envName, apiResults, runId, started.toISOString());   // the next run compares with this one
    live?.finish(result, status);
    return result;
  } catch (e) {
    live?.abort(e);
    throw e;
  }
}

/** Green = no failures and no errors. Skipped tests do not turn a run red; failing tests always do. */
export const isGreen = (r) => r.summary.failed === 0 && r.summary.errors === 0 && r.summary.setupErrors === 0;
