import { OPERATORS } from './assertions.js';
import { tokenize } from './jsonpath.js';
import { configuredGroups } from './groups.js';
import { envFor } from './environments.js';
import { releasesOf } from './assertion-sets.js';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const AUTH_TYPES = ['none', 'bearer', 'basic', 'apikey', 'oauth2_client_credentials'];
const AUTH_REQUIRED = {
  bearer: ['token'],
  basic: ['username', 'password'],
  apikey: ['name', 'value'],
  oauth2_client_credentials: ['tokenUrl', 'clientId', 'clientSecret'],
};

const API_KEYS = new Set(['name', 'description', 'tags', 'order', 'baseUrl', 'baseUrls', 'auth', 'headers', 'query', 'timeoutMs', 'retries', 'dependsOn', 'setVars', 'tests']);
const TEST_KEYS = new Set(['name', 'description', 'method', 'path', 'url', 'headers', 'query', 'body', 'form', 'rawBody', 'auth', 'expect', 'extract', 'setVars', 'skip', 'retries', 'timeoutMs', 'poll', 'scenario', 'version', 'derivedFrom', 'followRedirects', 'issue', 'when', 'provides', 'critical', 'expectRelease']);
const EXPECT_KEYS = new Set(['status', 'maxTimeMs', 'headers', 'body', 'bodyContains', 'bodyEmpty', 'bytes', 'schema']);
const POLL_KEYS = new Set(['until', 'abortOn', 'intervalMs', 'maxAttempts', 'readOnly']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function validateAuth(auth, where, errors) {
  if (auth === undefined || auth === 'none') return;
  if (typeof auth !== 'object' || auth === null) return errors.push(`${where}: auth must be "none" or an object`);
  if (!AUTH_TYPES.includes(auth.type)) return errors.push(`${where}: auth.type must be one of ${AUTH_TYPES.join(', ')}`);
  for (const f of AUTH_REQUIRED[auth.type] ?? []) {
    if (auth[f] === undefined) errors.push(`${where}: auth.${f} is required for type "${auth.type}"`);
  }
  if (auth.type === 'apikey' && auth.in && !['header', 'query'].includes(auth.in)) {
    errors.push(`${where}: auth.in must be "header" or "query"`);
  }
}

/** Structural problems of ONE definition (empty array = valid). These stop the API from running. */
export function validateApi(api) {
  const errors = [];
  if (!isPlainObject(api)) return ['API definition must be a JSON object'];
  if (!api.name || typeof api.name !== 'string') errors.push('name is required (string)');
  if (api.tags !== undefined && !Array.isArray(api.tags)) errors.push('tags must be an array of strings');
  if (api.order !== undefined && typeof api.order !== 'number') errors.push('order must be a number');
  if (api.baseUrls !== undefined && !isPlainObject(api.baseUrls)) errors.push('baseUrls must be an object keyed by environment name');
  if (api.dependsOn !== undefined && (!Array.isArray(api.dependsOn) || api.dependsOn.some((d) => typeof d !== 'string'))) {
    errors.push('dependsOn must be an array of API names');
  }
  if (api.setVars !== undefined && !isPlainObject(api.setVars)) errors.push('setVars must be an object {varName: value}');
  validateAuth(api.auth, 'api', errors);
  if (!Array.isArray(api.tests) || api.tests.length === 0) {
    errors.push('tests must be a non-empty array');
    return errors;
  }
  const seen = new Set();
  const allNames = new Set(api.tests.map((x) => x?.name));
  api.tests.forEach((t, i) => {
    const where = `tests[${i}]${t?.name ? ` "${t.name}"` : ''}`;
    if (!isPlainObject(t)) return errors.push(`${where}: must be an object`);
    if (!t.name) errors.push(`${where}: name is required`);
    else if (seen.has(t.name)) errors.push(`${where}: duplicate test name`);
    else seen.add(t.name);
    if (!METHODS.includes(String(t.method ?? '').toUpperCase())) errors.push(`${where}: method must be one of ${METHODS.join(', ')}`);
    if (typeof t.path !== 'string' && typeof t.url !== 'string') errors.push(`${where}: path (or absolute url) is required`);
    if (t.body !== undefined && t.form !== undefined) errors.push(`${where}: use either body or form, not both`);
    if (!isPlainObject(t.expect)) errors.push(`${where}: expect is required (at least expect.status)`);
    else if (t.expect.status === undefined) errors.push(`${where}: expect.status is required`);
    // expectRelease: the complete expect of this test where config.environments.<env>.vars.release is that release (src/when.js)
    if (t.expectRelease !== undefined) {
      if (!isPlainObject(t.expectRelease) || !Object.keys(t.expectRelease).length) errors.push(`${where}: expectRelease must be an object {release: expect}, for example {"2026.09": {"status": 200}}`);
      else for (const [rel, ex] of Object.entries(t.expectRelease)) if (!isPlainObject(ex) || ex.status === undefined) errors.push(`${where}: expectRelease["${rel}"] must be a complete expect (at least status), not a patch`);
    }
    if (t.scenario !== undefined && !['positive', 'negative'].includes(t.scenario)) errors.push(`${where}: scenario must be "positive" or "negative"`);
    // a generated lower-version copy (src/derive.js) names the test it was copied from; a copy whose source is gone or renamed is stale: regenerate or remove it
    if (t.derivedFrom !== undefined && (typeof t.derivedFrom !== 'string' || !allNames.has(t.derivedFrom))) errors.push(`${where}: derivedFrom must name a test of this API (the source of this lower-version copy); run "node src/cli.js lower-versions --api <name>" to regenerate the copies`);
    if (t.version !== undefined && !/^v?\d{1,3}$/i.test(String(t.version))) errors.push(`${where}: version must look like "v1", "v2" ... (the API version of the request; by default it is the /v<N>/ segment of the path)`);
    if (t.when !== undefined && (!isPlainObject(t.when) || !Object.keys(t.when).length || Object.values(t.when).some((v) => !['string', 'number', 'boolean'].includes(typeof v)))) errors.push(`${where}: when must be an object {configVar: value} (text, number or true / false), e.g. { "cmEnabled": true }`);
    if (t.issue !== undefined && (typeof t.issue !== 'string' || !t.issue.trim())) errors.push(`${where}: issue must be a non-empty string describing the root cause of the failure`);
    if (t.setVars !== undefined && !isPlainObject(t.setVars)) errors.push(`${where}: setVars must be an object {varName: value}`);
    if (t.poll !== undefined) {
      if (!isPlainObject(t.poll) || !isPlainObject(t.poll.until) || !Object.keys(t.poll.until).length) {
        errors.push(`${where}: poll.until is required, e.g. {"$.status": "Success"}`);
      }
      const verb = String(t.method ?? '').toUpperCase();
      if (verb && verb !== 'GET' && !(verb === 'POST' && t.poll?.readOnly === true)) {
        errors.push(`${where}: poll is only allowed on GET tests (or on a POST that only reads, e.g. a status query, with "readOnly": true in poll): repeating a write would repeat the change`);
      }
    }
    for (const [k, v] of Object.entries(t.extract ?? {})) {
      if (typeof v !== 'string' && typeof v?.path !== 'string') errors.push(`${where}: extract.${k} must be a string ($.path, header:Name or status) or {path, pick}`);
      else if (typeof v === 'object' && v.pick !== undefined && !(Number.isInteger(v.pick) || v.pick === 'random')) errors.push(`${where}: extract.${k}.pick must be an index (a whole number) or "random"`);
    }
    validateAuth(t.auth, where, errors);
  });
  return errors;
}

// ============================================================ suite linter ============================================================

/** Every string in a value, object KEYS included (JSONPath keys may contain {{vars.x}}). */
function* strings(value) {
  if (typeof value === 'string') yield value;
  else if (Array.isArray(value)) for (const v of value) yield* strings(v);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { yield k; yield* strings(v); }
}

const REF = /\{\{\s*(vars|env|config)\.([^}\s|]+?)\s*(?:\|\s*(?:text|usDate)\s*)?\}\}/g;   // {{vars.x}}, the text cast {{vars.x|text}} and the V1 date format {{vars.x|usDate}}
const rootName = (n) => n.split(/[.[]/)[0];
function refsOf(value) {
  const out = [];
  for (const s of strings(value)) for (const m of s.matchAll(REF)) out.push({ scope: m[1], name: m[1] === 'env' ? m[2] : rootName(m[2]) });
  return out;
}

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

/** Checks an assertion rule: operator objects must not mix real operators with typos. */
function lintRule(rule, where, add) {
  if (!isPlainObject(rule)) return;
  const keys = Object.keys(rule);
  if (!keys.length) return;
  const known = keys.filter((k) => OPERATORS.includes(k));
  const unknown = keys.filter((k) => !OPERATORS.includes(k));
  if (known.length && unknown.length) add('error', where, `rule mixes operators with unknown key(s) ${unknown.map((k) => `"${k}"`).join(', ')}`);
  else if (!known.length) {
    for (const k of unknown) {
      const near = OPERATORS.map((op) => [op, distance(k.toLowerCase(), op.toLowerCase())]).filter(([, d]) => d <= 2).sort((a, b) => a[1] - b[1])[0]?.[0];
      if (near) add('warning', where, `"${k}" is compared as a literal object key - did you mean the operator "${near}"?`);
    }
  }
  if (isPlainObject(rule.every)) lintRule(rule.every, `${where}.every`, add);
}

function lintPath(p, where, add) {
  try { tokenize(String(p).replace(/\{\{[^}]*\}\}/g, 'x')); } catch (e) { add('error', where, `invalid JSONPath: ${e.message}`); }
}

/**
 * Static checks across ALL definitions, without calling any API. Returns [{ level, file, where, message }].
 * level "error" = this will break at run time; "warning" = suspicious but runnable.
 * entries: loadApis() result; config: parsed config.json; env: process.env (after loading .env).
 */
export function lintSuite(entries, { config = {}, env = process.env } = {}) {
  const issues = [];
  const valid = entries.filter((e) => e.def && !e.errors.length);
  const byName = new Map();
  const rank = (e) => entries.indexOf(e); // loadApis() is already sorted by order then file: this is the run order

  for (const e of entries) {
    if (e.def && !e.errors.length) {
      if (byName.has(e.def.name)) issues.push({ level: 'error', file: e.file, where: 'name', message: `API name "${e.def.name}" is also used by ${byName.get(e.def.name).file}` });
      else byName.set(e.def.name, e);
    }
  }

  const defsOf = (e) => {
    const names = new Set(Object.keys(e.def.setVars ?? {}));
    for (const t of e.def.tests) {
      Object.keys(t.setVars ?? {}).forEach((k) => names.add(k));
      Object.keys(t.extract ?? {}).forEach((k) => names.add(k));
    }
    return names;
  };
  const definers = new Map();
  for (const e of valid) for (const n of defsOf(e)) definers.set(n, [...(definers.get(n) ?? []), e.def.name]);

  // dependsOn: existence, run order, cycles
  const closure = (e, seen = new Set()) => {
    for (const name of e.def.dependsOn ?? []) {
      const dep = byName.get(name);
      if (dep && !seen.has(dep)) { seen.add(dep); closure(dep, seen); }
    }
    return seen;
  };
  for (const e of valid) {
    for (const name of e.def.dependsOn ?? []) {
      const dep = byName.get(name);
      const add = (level, message) => issues.push({ level, file: e.file, where: 'dependsOn', message });
      if (!dep) add('error', `depends on "${name}", which does not exist`);
      else if (rank(dep) >= rank(e)) add('error', `depends on "${name}" but runs BEFORE it (order ${e.def.order ?? 1000} vs ${dep.def.order ?? 1000}); raise this API's "order"`);
      else if (closure(dep).has(e)) add('error', `circular dependency with "${name}"`);
    }
  }

  const envNames = Object.keys(config.environments ?? {});
  const warnedEnv = new Set();
  const usedEnv = new Set();                                            // every {{env.X}} of the suite: each environment with an envPrefix needs <prefix>X (checked below)
  const defaultEnvVars = envFor(config.environments?.[config.defaultEnv], env);   // what {{env.X}} reads in the default environment

  for (const e of valid) {
    const api = e.def;
    const add = (level, where, message) => issues.push({ level, file: e.file, where, message });
    const available = new Set();
    for (const dep of closure(e)) for (const n of defsOf(dep)) available.add(n);

    const checkRefs = (value, where) => {
      for (const { scope, name } of refsOf(value)) {
        if (scope === 'env') usedEnv.add(name);
        if (scope === 'vars' && !available.has(name)) {
          const by = definers.get(name);
          const later = defsOf(e).has(name);
          if (later) add('error', where, `{{vars.${name}}} is used before anything in this API has defined it`);
          else if (by) add('error', where, `{{vars.${name}}} is defined by "${by[0]}", which this API does not depend on (add it to dependsOn)`);
          else add('error', where, `{{vars.${name}}} is never defined (no setVars or extract creates it)`);
        } else if (scope === 'env' && !(name in defaultEnvVars) && !warnedEnv.has(name)) {
          warnedEnv.add(name);
          add('warning', where, `environment variable ${name} is not set (.env / process environment)`);
        } else if (scope === 'config' && envNames.some((n) => !(name in (config.environments[n].vars ?? {})))) {
          add('warning', where, `{{config.${name}}} is missing in config environment(s): ${envNames.filter((n) => !(name in (config.environments[n].vars ?? {}))).join(', ')}`);
        }
      }
    };
    const defineAll = (setVars, where) => {
      for (const [k, v] of Object.entries(setVars ?? {})) { checkRefs(v, `${where} setVars.${k}`); available.add(k); }
    };

    checkRefs({ headers: api.headers, query: api.query, auth: api.auth, baseUrl: api.baseUrl, baseUrls: api.baseUrls }, 'api');
    defineAll(api.setVars, 'api');

    for (const k of Object.keys(api)) if (!API_KEYS.has(k)) add('warning', 'api', `unknown key "${k}" (ignored by the engine)`);

    for (const t of api.tests) {
      const where = `"${t.name}"`;
      for (const k of Object.keys(t)) if (!TEST_KEYS.has(k)) add('warning', where, `unknown key "${k}" (ignored by the engine)`);
      for (const k of Object.keys(t.expect ?? {})) if (!EXPECT_KEYS.has(k)) add('warning', where, `unknown expect key "${k}" (ignored by the engine)`);
      // every expect of the test: the normal one and one per release
      const releaseExpects = isPlainObject(t.expectRelease) ? Object.entries(t.expectRelease).filter(([, e]) => isPlainObject(e)) : [];
      for (const [rel, ex] of releaseExpects) {
        for (const k of Object.keys(ex)) if (!EXPECT_KEYS.has(k)) add('warning', where, `unknown expect key "${k}" in expectRelease["${rel}"] (ignored by the engine)`);
        if (!releasesOf(config).includes(rel)) add('warning', where, `expectRelease["${rel}"]: no environment has vars.release "${rel}" and config.assertions.releases does not list it, so this expectation is never used`);
      }
      // when: the config variable must exist in every environment, else the test never runs there (and nothing says why)
      for (const name of Object.keys(isPlainObject(t.when) ? t.when : {})) {
        const lacking = envNames.filter((n) => !(name in (config.environments[n].vars ?? {})));
        if (lacking.length) add('warning', where, `when: {{config.${name}}} is missing in config environment(s): ${lacking.join(', ')}, so this test never runs there`);
      }
      for (const k of Object.keys(t.poll ?? {})) if (!POLL_KEYS.has(k)) add('warning', where, `unknown poll key "${k}"`);

      defineAll(t.setVars, where);
      const { setVars, extract, description, issue, provides, critical, skip, name, ...rest } = t;
      // critical: the reason the flow cannot go on without this step; when it fails or errors the run ends right there (nothing after it is run)
      if (critical !== undefined) {
        if (typeof critical !== 'string' || !critical.trim()) add('error', where, '"critical" must be a text that says why the flow cannot go on when this step fails');
        else if (skip || [].concat(t.expect?.status ?? []).some((s) => s >= 400) || t.scenario === 'negative') add('warning', where, '"critical" has no effect on a skipped or negative test: a negative test is meant to get an error answer');
      }
      // provides: the reason this step must run whenever the API is only a prerequisite (data the dependent APIs use by name, a state they need)
      if (provides !== undefined) {
        if (typeof provides !== 'string' || !provides.trim()) add('error', where, '"provides" must be a text that says what the step leaves for the dependent APIs');
        else if (skip || [].concat(t.expect?.status ?? []).some((s) => s >= 400) || t.scenario === 'negative') add('warning', where, '"provides" has no effect on a skipped or negative test: only positive tests are setup steps');
      }
      checkRefs(rest, where);
      checkRefs(Object.values(extract ?? {}), where);

      // paths and rules
      for (const p of Object.keys(t.expect?.body ?? {})) lintPath(p, `${where} expect.body`, add);
      for (const [p, rule] of Object.entries(t.expect?.body ?? {})) lintRule(rule, `${where} expect.body["${p}"]`, add);
      for (const [h, rule] of Object.entries(t.expect?.headers ?? {})) lintRule(rule, `${where} expect.headers.${h}`, add);
      for (const [rel, ex] of releaseExpects) {
        for (const p of Object.keys(ex.body ?? {})) lintPath(p, `${where} expectRelease["${rel}"].body`, add);
        for (const [p, rule] of Object.entries(ex.body ?? {})) lintRule(rule, `${where} expectRelease["${rel}"].body["${p}"]`, add);
        for (const [h, rule] of Object.entries(ex.headers ?? {})) lintRule(rule, `${where} expectRelease["${rel}"].headers.${h}`, add);
      }
      for (const side of ['until', 'abortOn']) for (const [p, rule] of Object.entries(t.poll?.[side] ?? {})) { lintPath(p, `${where} poll.${side}`, add); lintRule(rule, `${where} poll.${side}`, add); }
      for (const spec of Object.values(extract ?? {})) {
        const p = typeof spec === 'string' ? spec : spec?.path;
        if (typeof p === 'string' && p.startsWith('$')) lintPath(p, `${where} extract`, add);
      }

      // leftovers from probing: "any status" lists that mix success and error codes
      const st = [].concat(t.expect?.status ?? []);
      if (st.some((s) => s < 400) && st.some((s) => s >= 400)) add('warning', where, `expect.status ${JSON.stringify(st)} accepts both success and error - tighten it to the real behaviour`);

      // the user's rule (2026-12-05): no test is skipped. A test that cannot pass yet runs and fails strict with an "issue" text; the engine still honours `skip`, the lint refuses it
      if (skip) add('warning', where, '"skip" is not allowed in this suite: every test runs, even when the run is slow - remove it (a test that cannot pass yet fails strict with an "issue" text)');
      else for (const k of Object.keys(extract ?? {})) available.add(k);
    }
  }

  // config.tokenRefresh must point at a real test
  if (config.tokenRefresh) {
    const e = byName.get(config.tokenRefresh.api);
    if (!e) issues.push({ level: 'error', file: 'config/config.json', where: 'tokenRefresh', message: `API "${config.tokenRefresh.api}" does not exist` });
    else if (!e.def.tests.some((t) => t.name === config.tokenRefresh.test)) issues.push({ level: 'error', file: 'config/config.json', where: 'tokenRefresh', message: `test "${config.tokenRefresh.test}" does not exist in "${config.tokenRefresh.api}"` });
  }

  // config.environments.<env>.headers are sent with EVERY request: their placeholders must exist (a typo would fail every test of the run)
  for (const [envName, envCfg] of Object.entries(config.environments ?? {})) {
    for (const [header, value] of Object.entries(envCfg.headers ?? {})) {
      const where = `environments.${envName}.headers.${header}`;
      if (typeof value !== 'string') { issues.push({ level: 'error', file: 'config/config.json', where, message: 'a header value must be text' }); continue; }
      for (const m of value.matchAll(/\{\{\s*(config|env)\.([^}\s|]+)\s*\}\}/g)) {
        if (m[1] === 'config' && !(m[2] in (envCfg.vars ?? {}))) issues.push({ level: 'error', file: 'config/config.json', where, message: `{{config.${m[2]}}} is not defined in environments.${envName}.vars` });
        if (m[1] === 'env' && !(m[2] in envFor(envCfg, env))) issues.push({ level: 'warning', file: 'config/config.json', where, message: `{{env.${m[2]}}} is not set (add it to .env${envCfg.envPrefix ? ` as ${envCfg.envPrefix}${m[2]}` : ''})` });
      }
    }
    // an environment with its own login (envPrefix) needs every variable the suite reads, under its own name: no fallback to another environment's secret
    if (envCfg.envPrefix) {
      const missing = [...usedEnv].filter((name) => !(`${envCfg.envPrefix}${name}` in env));
      if (missing.length) issues.push({ level: 'warning', file: 'config/config.json', where: `environments.${envName}.envPrefix`, message: `not set in .env (${envName} signs in with its own client): ${missing.map((n) => `${envCfg.envPrefix}${n}`).join(', ')}` });
    }
  }

  // config.groups: an API that carries no group tag is part of the full run but is left out of every "run a group" run. (The token pre-test runs in every run.)
  const groups = configuredGroups(config);
  if (groups.length) {
    const tags = new Set(groups.map((g) => g.tag));
    for (const e of valid) {
      if (e.def.name === config.tokenRefresh?.api || (e.def.tags ?? []).some((t) => tags.has(t))) continue;
      issues.push({ level: 'warning', file: e.file, where: 'tags', message: `carries no group tag (${groups.map((g) => g.tag).join(' | ')}): a run of a group would leave it out` });
    }
  }
  return issues;
}
