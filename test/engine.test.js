// Self-tests for the engine: `npm run selftest`. No real API is called: an in-process stub server plays the API,
// and API_* environment variables point the engine at a throw-away workspace (see src/paths.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-selftest-'));
Object.assign(process.env, {
  API_APIS_DIR: path.join(tmp, 'apis'), API_CONFIG_FILE: path.join(tmp, 'config.json'),
  API_REPORTS_DIR: path.join(tmp, 'reports'), API_ENV_FILE: path.join(tmp, '.env'),
  API_DEFAULTS_FILE: path.join(tmp, 'defaults.json'),   // the saved default assertion set: never the real config/defaults.json
});
fs.mkdirSync(process.env.API_APIS_DIR, { recursive: true });
fs.writeFileSync(process.env.API_ENV_FILE, 'STUB_SECRET=good\n');

const { query } = await import('../src/jsonpath.js');
const { resolve } = await import('../src/template.js');
const { evaluate, checkExpectations } = await import('../src/assertions.js');
const { validateApi, lintSuite } = await import('../src/validate.js');
const { redactBody, limitBody } = await import('../src/redact.js');
const { pruneRuns, listRuns } = await import('../src/runs.js');
const { runSuite, isGreen } = await import('../src/runner.js');
const { writeReports } = await import('../src/reporter.js');
const { collectIssues } = await import('../src/issues.js');
const setsLib = await import('../src/assertion-sets.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ============================================================ jsonpath ============================================================
describe('jsonpath', () => {
  const data = { a: { b: [{ id: 1, n: 'x y' }, { id: 2, n: "it's" }] }, list: [10, 20, 30], 'we ird': 1 };
  test('keys, indexes and negative indexes', () => {
    assert.deepEqual(query(data, '$.a.b[1].id'), { found: true, value: 2 });
    assert.equal(query(data, '$.list[-1]').value, 30);
    assert.equal(query(data, "$['we ird']").value, 1);
  });
  test('missing paths are not found', () => assert.equal(query(data, '$.a.zzz').found, false));
  test('wildcards return lists', () => assert.deepEqual(query(data, '$.a.b[*].id').value, [1, 2]));
  test('filter by value, with a following field', () => {
    assert.deepEqual(query(data, "$.a.b[?(@.n=='x y')].id").value, [1]);
    assert.deepEqual(query(data, '$.a.b[?(@.id==2)].n').value, ["it's"]);
    assert.deepEqual(query(data, "$.a.b[?(@.id=='nope')]").value, []);
  });
  test('invalid syntax throws', () => assert.throws(() => query(data, '$..x'), /Invalid JSONPath/));
  test('must start with $', () => assert.throws(() => query(data, 'a.b'), /must start with \$/));
});

// ============================================================ template ============================================================
describe('template', () => {
  const ctx = { vars: { n: 5, obj: { id: 1, name: 'old' }, s: 'x' }, env: { E: 'env-value' }, config: { cmid: '9' } };
  test('a lone placeholder keeps its type', () => assert.equal(resolve('{{vars.n}}', ctx), 5));
  test('inline placeholders become text', () => assert.equal(resolve('id-{{vars.n}}-{{env.E}}-{{config.cmid}}', ctx), 'id-5-env-value-9'));
  test('dynamic values differ on every use', () => assert.notEqual(resolve('{{$uuid}}', ctx), resolve('{{$uuid}}', ctx)));
  test('$badGuid looks like a GUID but is not a valid one', () => {
    for (let i = 0; i < 50; i++) {
      const id = resolve('{{$badGuid}}', ctx);
      assert.match(id, /^[0-9a-z]{8}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{12}$/);
      assert.doesNotMatch(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
  });
  test('{{x|text}} makes a lone placeholder text (the API wants "1", the saved value is the number 1)', () => {
    assert.equal(resolve('{{vars.n|text}}', ctx), '5');
    assert.equal(resolve('{{ vars.n | text }}', ctx), '5');
    assert.equal(resolve('{{config.cmid|text}}', ctx), '9');
    assert.equal(typeof resolve('{{$randomInt|text}}', ctx), 'string');
    assert.deepEqual(resolve({ a: '{{vars.n|text}}', b: '{{vars.n}}', c: 'v{{vars.n|text}}' }, ctx), { a: '5', b: 5, c: 'v5' });
    assert.throws(() => resolve('{{vars.missing|text}}', ctx), /Unresolved variable \{\{vars\.missing\}\}/);
  });
  test('{{x|usDate}} writes a date the way V1 of the DC data API does (MM/DD/YYYY); a time is ignored, a non-date fails loudly', () => {
    const c = { ...ctx, vars: { ...ctx.vars, d: '2024-01-31', dt: '2026-04-28T10:20:30', bad: '31/01/2024' } };
    assert.equal(resolve('{{vars.d|usDate}}', c), '01/31/2024');
    assert.equal(resolve('{{ vars.dt | usDate }}', c), '04/28/2026');
    assert.equal(resolve('from {{vars.d|usDate}} on', c), 'from 01/31/2024 on');
    assert.equal(resolve('{{$randomDate|usDate}}', c).replace(/\d/g, '9'), '99/99/9999');
    assert.throws(() => resolve('{{vars.bad|usDate}}', c), /"31\/01\/2024" is not a date like 2024-01-31/);
    assert.throws(() => resolve('{{vars.missing|usDate}}', c), /Unresolved variable/);
    // the validator knows it as a reference to a variable (so an undefined variable is still found)
    const lint = (v) => lintSuite([{ file: 'u.json', errors: [], def: { name: 'U', tags: [], tests: [{ name: 't', method: 'GET', path: '/x', headers: { A: v }, expect: { status: 200 } }] } }], { config: { environments: { sat: { vars: {} } } } }).map((i) => i.message).join(' | ');
    assert.match(lint('{{vars.nope|usDate}}'), /nope/, 'an undefined variable behind the filter is reported');
  });
  test('unresolved variables fail loudly', () => assert.throws(() => resolve('{{vars.missing}}', ctx), /Unresolved variable/));
  test('unknown scopes fail loudly', () => assert.throws(() => resolve('{{foo.x}}', ctx), /Unknown variable scope/));
  test('placeholders inside object keys are resolved', () => assert.deepEqual(resolve({ '$[?(@.id==\'{{vars.s}}\')]': 1 }, ctx), { "$[?(@.id=='x')]": 1 }));
  test('$merge copies an object and overrides fields', () =>
    assert.deepEqual(resolve([{ $merge: ['{{vars.obj}}', { name: 'new', extra: true }] }], ctx), [{ id: 1, name: 'new', extra: true }]));
  test('$merge rejects non-objects', () => assert.throws(() => resolve({ $merge: ['{{vars.n}}'] }, ctx), /must resolve to objects/));
});

// ============================================================ assertions ============================================================
describe('assertions', () => {
  const cases = [
    ['equals', 5, 5, true], ['equals', 5, 6, false], ['literal object', { a: 1 }, { a: 1 }, true],
    [{ type: 'integer' }, 3, undefined, true], [{ type: 'integer' }, 3.5, undefined, false], [{ type: 'array' }, [], undefined, true],
    [{ contains: 'ell' }, 'hello', undefined, true], [{ contains: 2 }, [1, 2], undefined, true], [{ notContains: 9 }, [1, 2], undefined, true],
    [{ containsAll: [1, 3] }, [3, 2, 1], undefined, true], [{ containsAll: [1, 9] }, [3, 2, 1], undefined, false],
    [{ sum: 0 }, [6000, -2500, -3500], undefined, true], [{ sum: 0 }, [1, 2], undefined, false], [{ sum: 0 }, [0.1, 0.2, -0.3], undefined, true],
    [{ matches: '^a.c$' }, 'abc', undefined, true], [{ gt: 1, lt: 3 }, 2, undefined, true], [{ gte: 3 }, 2, undefined, false],
    [{ length: 2 }, [1, 2], undefined, true], [{ minLength: 3 }, 'ab', undefined, false], [{ in: ['a', 'b'] }, 'b', undefined, true],
    [{ notEmpty: true }, '', undefined, false], [{ every: { type: 'string' } }, ['a', 'b'], undefined, true], [{ every: { type: 'string' } }, ['a', 1], undefined, false],
    [{ exists: false }, undefined, undefined, true],
  ];
  for (const [rule, actual, literal, pass] of cases) {
    const isOp = typeof rule === 'object' && rule !== null && !Array.isArray(rule) && literal === undefined && !['literal object'].includes(rule);
    test(`${JSON.stringify(rule)} on ${JSON.stringify(actual)} -> ${pass ? 'pass' : 'fail'}`, () => {
      const [r, a, found] = isOp ? [rule, actual, actual !== undefined || rule.exists === false ? true : false] : [literal, actual, true];
      const exists = rule.exists === false;
      assert.equal(evaluate(exists ? undefined : a, !exists, r).length === 0, pass);
    });
  }
  test('expectations: status list, bodyEmpty, schema, expected/actual capture', () => {
    const res = { status: 204, headers: {}, text: '', json: undefined, durationMs: 5 };
    const out = checkExpectations({ status: [200, 204], bodyEmpty: true, maxTimeMs: 10 }, res);
    assert.ok(out.every((x) => x.pass));
    assert.deepEqual(out[0].expected, [200, 204]);
    assert.equal(out[0].actual, 204);
    const bad = checkExpectations({ status: 200, body: { '$.id': { type: 'string' } }, schema: { type: 'object', required: ['id'] } }, { status: 200, headers: {}, text: '{"id":1}', json: { id: 1 }, durationMs: 1 });
    assert.equal(bad.filter((x) => !x.pass).length, 1);
  });
});

// ============================================================ redaction ============================================================
describe('redaction', () => {
  test('secret-looking fields are masked, others are kept', () => {
    const out = redactBody({ client_secret: 'x', accessToken: 'y', nested: [{ password: 'z', keep: 1 }], token_type: 'Bearer' });
    assert.deepEqual(out, { client_secret: '***', accessToken: '***', nested: [{ password: '***', keep: 1 }], token_type: 'Bearer' });
  });
  test('big bodies are replaced by a preview marker', () => {
    const out = limitBody({ a: 'x'.repeat(500) }, 100);
    assert.equal(out._truncated, true);
    assert.equal(out.preview.length, 100);
    assert.deepEqual(limitBody({ a: 1 }, 100), { a: 1 });
  });
});

// ============================================================ validation + lint ============================================================
describe('validate + lint', () => {
  const ok = (extra = {}) => ({ name: 'A', tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 } }], ...extra });
  const entry = (def, file = `${def.name}.json`) => ({ file, def, errors: validateApi(def) });

  test('structural errors', () => {
    assert.match(validateApi({}).join(), /name is required/);
    assert.match(validateApi(ok({ tests: [{ name: 't', method: 'FETCH', expect: {} }] })).join(), /method must be/);
    assert.match(validateApi(ok({ tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 }, issue: '' }] })).join(), /issue must be/);
    assert.deepEqual(validateApi(ok()), []);
  });
  test('undefined variable, dependsOn missing, wrong run order', () => {
    const a = entry({ name: 'Auth', order: 1, tests: [{ name: 'login', method: 'POST', path: '/t', expect: { status: 200 }, extract: { accessToken: '$.t' } }] });
    const b = entry({ name: 'B', order: 2, tests: [{ name: 'use', method: 'GET', path: '/{{vars.accessToken}}/{{vars.ghost}}', expect: { status: 200 } }] });
    const msgs = lintSuite([a, b]).map((i) => i.message).join('\n');
    assert.match(msgs, /accessToken\}\} is defined by "Auth".*dependsOn/);
    assert.match(msgs, /ghost\}\} is never defined/);
    // the text cast does not hide a variable from the check, and a defined one is found through it
    const castUser = entry({ name: 'C', order: 3, dependsOn: ['Auth'], tests: [{ name: 'use', method: 'GET', path: '/{{vars.accessToken|text}}/{{vars.spook|text}}', expect: { status: 200 } }] });
    const msgsC = lintSuite([a, castUser]).map((i) => i.message).join('\n');
    assert.match(msgsC, /spook\}\} is never defined/);
    assert.doesNotMatch(msgsC, /accessToken/);
    const c = entry({ name: 'C', order: 0, dependsOn: ['Auth'], tests: [{ name: 'x', method: 'GET', path: '/x', expect: { status: 200 } }] });
    assert.match(lintSuite([c, a]).map((i) => i.message).join('\n'), /runs BEFORE it/);
  });
  test('a variable defined later in the same API is flagged; a skipped test defines nothing', () => {
    const a = entry({ name: 'A', tests: [
      { name: 'one', method: 'GET', path: '/{{vars.later}}', expect: { status: 200 } },
      { name: 'two', method: 'GET', path: '/x', expect: { status: 200 }, extract: { later: '$.id' } },
      { name: 'three', method: 'GET', path: '/x', expect: { status: 200 }, skip: 'blocked', extract: { never: '$.id' } },
      { name: 'four', method: 'GET', path: '/{{vars.never}}', expect: { status: 200 } },
    ] });
    const msgs = lintSuite([a]).filter((i) => i.level === 'error').map((i) => i.message).join('\n');
    assert.match(msgs, /later\}\} is used before/);
    assert.match(msgs, /never\}\}/);
  });
  test('skip is refused by the lint (no test is skipped: the user\'s rule of 2026-12-05); a loose status list on a skipped test is flagged too', () => {
    const a = entry({ name: 'A', tests: [
      { name: 'blocked one', method: 'GET', path: '/x', expect: { status: [200, 400] }, skip: 'blocked' },
      { name: 'runs', method: 'GET', path: '/x', expect: { status: 200 } },
    ] });
    const warnings = lintSuite([a]).filter((i) => i.level === 'warning');
    const refused = warnings.filter((i) => /"skip" is not allowed/.test(i.message));
    assert.deepEqual(refused.map((i) => i.where), ['"blocked one"'], 'only the skipped test is named');
    assert.ok(warnings.some((i) => i.where === '"blocked one"' && /accepts both success and error/.test(i.message)), 'a skipped test is no longer exempt from the loose-status warning');
    assert.equal(lintSuite([entry({ name: 'B', tests: [{ name: 'runs', method: 'GET', path: '/x', expect: { status: 200 } }] })]).filter((i) => /skip/.test(i.message)).length, 0);
  });
  test('operator typos, bad JSONPath and loose status lists', () => {
    const a = entry({ name: 'A', tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: [200, 400], body: { '$.a': { containsAl: [1] }, '$..bad': 1, '$.b': { equals: 1, bogus: 2 } } } }] });
    const issues = lintSuite([a]);
    const text = issues.map((i) => `${i.level}:${i.message}`).join('\n');
    assert.match(text, /warning:.*containsAl.*containsAll/);
    assert.match(text, /error:invalid JSONPath/);
    assert.match(text, /error:rule mixes operators/);
    assert.match(text, /warning:expect.status/);
  });
  test('the real definitions have no lint errors', async () => {
    const real = await import('node:child_process');
    const out = real.spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'validate'], { env: { ...process.env, API_APIS_DIR: '', API_CONFIG_FILE: '', API_REPORTS_DIR: '', API_ENV_FILE: '' }, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stdout + out.stderr);
  });
});

// ============================================================ end-to-end against a stub API ============================================================
const state = { issued: 0, items: [], polls: 0, resetHits: 0 };
let server;
let baseUrl;

const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://stub');
    const raw = await readBody(req);
    const json = (() => { try { return JSON.parse(raw); } catch { return undefined; } })();
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    const auth = req.headers.authorization ?? '';
    if (url.pathname === '/oauth2/token') {
      if (new URLSearchParams(raw).get('client_secret') !== 'good') return send(400, { error: 'invalid_client' });
      state.issued++;
      return send(200, { access_token: `tok-${state.issued}`, token_type: 'Bearer', expires_in: 3600 });
    }
    if (!auth.startsWith('Bearer tok-')) return send(401, { message: 'Invalid token', statusCode: 401 });
    if (/^\/v\d+\/items$/.test(url.pathname)) url.pathname = '/items';   // every API version of the items route answers the same (the API-versions tests)
    if (url.pathname === '/whoami') return send(200, { cmid: req.headers['x-lonestar-cmid'] ?? null });   // echoes the tenant header of the request
    if (url.pathname === '/expire-first') {
      if (auth === 'Bearer tok-1') return send(401, { type: 'https://x/#keymanagement.service.access_token_expired', title: 'Access Token expired', status: 401 });
      return send(200, { ok: true, token: auth.slice(7) });
    }
    if (url.pathname === '/items' && req.method === 'POST') { const item = { id: `id-${state.items.length + 1}`, name: json.name, rev: 1 }; state.items.push(item); return send(201, item); }
    if (url.pathname === '/items' && req.method === 'GET') return send(200, state.items);
    if (url.pathname === '/items' && req.method === 'PUT') {
      for (const u of json) Object.assign(state.items.find((i) => i.id === u.id) ?? {}, u, { rev: 2 });
      return send(200, { items: json, successCount: json.length });
    }
    if (url.pathname === '/items' && req.method === 'DELETE') { state.items = state.items.filter((i) => !json.some((d) => d.id === i.id)); res.writeHead(200); return res.end(); }
    if (url.pathname === '/op-never') return send(200, { status: 'Running' });   // an operation that never finishes: the poll runs until its limit
    if (url.pathname === '/op-final') { state.finalPolls = (state.finalPolls ?? 0) + 1; return send(200, { status: state.finalPolls < 3 ? 'Running' : 'Completed' }); }   // an operation whose final status is Completed, not Success
    if (url.pathname === '/op') { state.polls++; return send(200, { status: state.polls < 3 ? 'Running' : 'Success' }); }
    if (url.pathname === '/always-500') { res.writeHead(500); return res.end(); }
    if (url.pathname === '/reset') { state.resetHits++; return req.socket.destroy(); }
    if (url.pathname === '/pdf') { // a binary download: text markers, bytes that are not valid UTF-8, a filler of known size
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename=report.pdf' });
      return res.end(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0xff, 0xfe, 0x00, 0x80]), Buffer.alloc(2000, 7), Buffer.from('\n%%EOF\n')]));
    }
    if (url.pathname === '/slow') { await new Promise((r) => setTimeout(r, Number(url.searchParams.get('ms') ?? 300))); return send(200, { ok: true }); }
    if (url.pathname === '/echo-secret') return send(200, { data: 1, access_token: 'SECRETVALUE', nested: { client_secret: 'SECRETVALUE' } });
    if (url.pathname === '/missing') return send(404, { message: 'nope' });
    return send(404, { message: 'no route' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const write = (name, def) => fs.writeFileSync(path.join(process.env.API_APIS_DIR, `${name}.json`), JSON.stringify(def, null, 2));
  fs.writeFileSync(process.env.API_CONFIG_FILE, JSON.stringify({
    defaultEnv: 'test', settings: { timeoutMs: 5000, retries: 0, reportsKeep: 3, networkRetryDelaysMs: [10, 10] },
    tokenRefresh: { api: 'Auth', test: 'Get token' },
    environments: { test: { baseUrl, vars: { cmid: '5' } } },
  }));
  write('auth', { name: 'Auth', order: 1, auth: 'none', tests: [
    { name: 'Get token', method: 'POST', path: '/oauth2/token', form: { client_secret: '{{env.STUB_SECRET}}' }, expect: { status: 200, body: { '$.access_token': { type: 'string' } } }, extract: { accessToken: '$.access_token' } },
    { name: 'Wrong secret is rejected', method: 'POST', path: '/oauth2/token', form: { client_secret: 'bad' }, expect: { status: 400 } },
  ] });
  write('items', { name: 'Items', order: 10, dependsOn: ['Auth'], tags: ['crud'], auth: { type: 'bearer', token: '{{vars.accessToken}}' },
    setVars: { itemName: 'item-{{$randomString}}' }, headers: { 'X-Cmid': '{{config.cmid}}' }, tests: [
      { name: 'Create item', method: 'POST', path: '/items', body: { name: '{{vars.itemName}}' }, expect: { status: 201, body: { '$.name': '{{vars.itemName}}' } }, extract: { itemId: '$.id' } },
      { name: 'List shows the item', method: 'GET', path: '/items', expect: { status: 200, body: { "$[?(@.id=='{{vars.itemId}}')]": { length: 1 } } }, extract: { itemObj: { path: "$[?(@.id=='{{vars.itemId}}')]", pick: 0 } } },
      { name: 'Update with $merge keeps the other fields', method: 'PUT', path: '/items', body: [{ $merge: ['{{vars.itemObj}}', { name: 'renamed' }] }], expect: { status: 200, body: { '$.successCount': 1, '$.items[0].id': '{{vars.itemId}}', '$.items[0].name': 'renamed' } } },
      { name: 'List shows the rename', method: 'GET', path: '/items', expect: { status: 200, body: { "$[?(@.id=='{{vars.itemId}}')].name": { equals: ['renamed'] } } } },
      { name: 'Delete returns an empty body', method: 'DELETE', path: '/items', body: [{ id: '{{vars.itemId}}' }], expect: { status: 200, bodyEmpty: true } },
      { name: 'Deleted item is gone', method: 'GET', path: '/items', expect: { status: 200, body: { "$[?(@.id=='{{vars.itemId}}')]": { length: 0 } } } },
      { name: 'Poll until Success', method: 'GET', path: '/op', poll: { until: { '$.status': 'Success' }, intervalMs: 10, maxAttempts: 10 }, expect: { status: 200, body: { '$.status': 'Success' } } },
      { name: 'Expired token is refreshed', method: 'GET', path: '/expire-first', expect: { status: 200, body: { '$.token': 'tok-2' } } },
      { name: 'Secrets never reach the report', method: 'GET', path: '/echo-secret', expect: { status: 200, body: { '$.access_token': { type: 'string' } } } },
      { name: 'API defect with a documented root cause', method: 'GET', path: '/always-500', expect: { status: [400, 404] }, issue: 'HTTP 500 on bad input' },
      { name: 'Unknown path is a negative scenario', method: 'GET', path: '/missing', expect: { status: 404 } },
      { name: 'Skipped test', method: 'GET', path: '/items', expect: { status: 200 }, skip: 'blocked' },
      { name: 'Real regression', method: 'GET', path: '/items', expect: { status: 201 } },
    ] });
  write('second', { name: 'Second', order: 20, dependsOn: ['Items'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
    { name: 'Uses a variable from another API', method: 'GET', path: '/items', headers: { 'X-Item': '{{vars.itemId}}' }, expect: { status: 200 } },
  ] });
});
after(() => { server?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const find = (result, api, name) => result.apis.find((a) => a.name === api).tests.find((t) => t.name === name);

describe('end-to-end run against a stub API', () => {
  let result;
  before(async () => { state.issued = 0; state.items = []; state.polls = 0; result = await runSuite({}); });

  test('a failure is always a failure: a documented root cause never downgrades it, so the run is red', () => {
    assert.equal(find(result, 'Items', 'Create item').status, 'passed');
    assert.equal(find(result, 'Items', 'API defect with a documented root cause').status, 'failed');
    assert.equal(find(result, 'Items', 'API defect with a documented root cause').issue, 'HTTP 500 on bad input');
    assert.equal(find(result, 'Items', 'Skipped test').status, 'skipped');
    assert.equal(find(result, 'Items', 'Real regression').status, 'failed');
    assert.equal(result.summary.failed, 2);
    assert.equal(result.summary.known, undefined, 'there is no known-issue category');
    assert.equal(isGreen(result), false);
  });
  test('variables flow: setVars, extract, filter+pick, $merge, templated keys, empty-body check', () => {
    for (const n of ['Create item', 'List shows the item', 'Update with $merge keeps the other fields', 'List shows the rename', 'Delete returns an empty body', 'Deleted item is gone']) {
      assert.equal(find(result, 'Items', n).status, 'passed', n);
    }
  });
  test('dependsOn order and cross-API variables', () => assert.equal(find(result, 'Second', 'Uses a variable from another API').status, 'passed'));
  test('polling repeats the request until the condition holds', () => {
    const t = find(result, 'Items', 'Poll until Success');
    assert.equal(t.status, 'passed');
    assert.equal(t.assertions[0].polls, 3);
  });
  test('expired token: refreshed through the token test and the request is resent', () => {
    const t = find(result, 'Items', 'Expired token is refreshed');
    assert.equal(t.status, 'passed');
    assert.equal(t.tokenRefresh.count, 1);
    assert.equal(t.tokenRefresh.api, 'Auth');
  });
  test('scenario is inferred from the expected status', () => {
    assert.equal(find(result, 'Items', 'Create item').scenario, 'positive');
    assert.equal(find(result, 'Items', 'Unknown path is a negative scenario').scenario, 'negative');
    assert.equal(find(result, 'Auth', 'Wrong secret is rejected').scenario, 'negative');
  });
  test('secrets are masked everywhere in the result', () => {
    const text = JSON.stringify(result);
    assert.ok(!text.includes('SECRETVALUE'), 'secret value leaked');
    assert.ok(!/"tok-\d+"/.test(text), 'a bearer token leaked');
    assert.ok(!text.includes('"good"'), 'client secret leaked');
    assert.equal(find(result, 'Items', 'Create item').request.headers.authorization, '***');
    assert.equal(find(result, 'Auth', 'Get token').extracted.accessToken, '***');
  });
  test('request metadata is recorded (config vars in headers, full URL)', () => {
    const t = find(result, 'Items', 'Create item');
    assert.equal(t.request.headers['x-cmid'], '5');
    assert.ok(t.request.url.startsWith(baseUrl));
    assert.equal(t.response.status, 201);
  });
  test('API metadata for the viewer', () => {
    const api = result.apis.find((a) => a.name === 'Items');
    assert.deepEqual(api.dependsOn, ['Auth']);
    assert.equal(api.order, 10);
    assert.ok(api.durationMs > 0);
  });

  test('running one API pulls in its dependencies first; --test filters only the requested API', async () => {
    state.issued = 0; state.items = [];
    const r = await runSuite({ apis: ['Second'] });
    assert.deepEqual(r.apis.map((a) => a.name), ['Auth', 'Items', 'Second']);
    const filtered = await runSuite({ apis: ['Items'], test: 'Create item' });
    assert.equal(filtered.apis.find((a) => a.name === 'Items').tests.length, 1);
    assert.equal(filtered.apis.find((a) => a.name === 'Auth').tests.length, 2);
  });
  test('tag filter', async () => {
    const r = await runSuite({ tags: ['crud'] });
    assert.deepEqual(r.apis.map((a) => a.name), ['Auth', 'Items']);
  });
  test('bail stops at the first failure', async () => {
    state.issued = 0; state.items = []; state.polls = 0;
    const r = await runSuite({ apis: ['Items'], bail: true });
    const items = r.apis.find((a) => a.name === 'Items');
    assert.equal(items.tests.at(-1).name, 'API defect with a documented root cause');
    assert.equal(r.apis.some((a) => a.name === 'Second'), false);
  });
  test('an unknown API name is an error', async () => assert.rejects(() => runSuite({ apis: ['Nope'] }), /not found/));

  test('network retries: reads and never-sent failures are retried, writes after an ambiguous failure are not', async () => {
    const netFile = path.join(process.env.API_APIS_DIR, 'net.json');
    // a port that was free a moment ago and is closed now (fetch refuses well-known "bad" ports such as 9)
    const closedPort = await new Promise((ok) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
    fs.writeFileSync(netFile, JSON.stringify({ name: 'Net', order: 40, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'GET after a connection reset is retried', method: 'GET', path: '/reset', expect: { status: 200 } },
      { name: 'POST after a connection reset is NOT retried', method: 'POST', path: '/reset', body: {}, expect: { status: 200 } },
      { name: 'POST to a closed port (never sent) IS retried', method: 'POST', url: `http://127.0.0.1:${closedPort}/never`, body: {}, expect: { status: 200 } },
    ] }));
    try {
      state.issued = 0;
      state.resetHits = 0;
      const r = await runSuite({ apis: ['Net'], live: false });
      const t = (n) => r.apis.find((a) => a.name === 'Net').tests.find((x) => x.name.startsWith(n));
      assert.equal(t('GET after').status, 'error');
      assert.equal(t('GET after').networkRetries, 2);
      assert.equal(t('POST after').networkRetries, undefined);
      assert.equal(state.resetHits, 3 + 1, 'GET: 1 try + 2 retries; POST: 1 try');
      assert.equal(t('POST to a closed port').networkRetries, 2);
    } finally { fs.rmSync(netFile, { force: true }); }
  });
  test('live status: progress, current test and partial results are readable while the run executes', async () => {
    const { listRuns: runs, readLive: liveOf, readRun: readOne } = await import('../src/runs.js');
    fs.rmSync(process.env.API_REPORTS_DIR, { recursive: true, force: true });
    const slowFile = path.join(process.env.API_APIS_DIR, 'slow.json');
    fs.writeFileSync(slowFile, JSON.stringify({ name: 'Slow', order: 30, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'First slow call', method: 'GET', path: '/slow?ms=500', expect: { status: 200 } },
      { name: 'Second slow call', method: 'GET', path: '/slow?ms=500', expect: { status: 200 } },
      { name: 'Third slow call', method: 'GET', path: '/slow?ms=500', expect: { status: 200 } },
    ] }));
    try {
      state.issued = 0;
      const running = runSuite({ apis: ['Slow'] });
      let seen = null;
      for (let i = 0; i < 100 && !seen; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const [run] = runs();
        const live = run && liveOf(run.id);
        if (live?.status === 'running' && live.progress.done >= 1 && live.current) seen = { run, live };
      }
      assert.ok(seen, 'never observed a running run with progress and a current test');
      assert.equal(seen.live.progress.total, 5, 'plan: 2 auth tests + 3 slow tests');
      assert.ok(seen.live.counts.passed >= 1);
      assert.match(seen.live.current.test, /slow call/);
      assert.equal(seen.run.status, 'running');
      assert.ok(seen.run.progress.done < seen.run.progress.total);
      assert.deepEqual(seen.live.plan.map((p) => p.name), ['Auth', 'Slow']);
      const partial = readOne(seen.run.id);
      assert.equal(partial.meta.status, 'running');
      assert.ok(partial.apis.length >= 1);
      assert.deepEqual(partial.meta.plan.map((p) => p.total), [2, 3]);

      const result = await running;
      assert.equal(result.meta.status, 'finished');
      const finalLive = liveOf(seen.run.id);
      assert.equal(finalLive.status, 'finished');
      assert.deepEqual(finalLive.progress, { done: 5, total: 5 });
      assert.equal(readOne(seen.run.id).meta.status, 'finished');
      assert.equal(runs()[0].status, 'finished');
    } finally { fs.rmSync(slowFile, { force: true }); }
  });
  test('a run whose heartbeat stopped is reported as interrupted', async () => {
    const { listRuns: runs, liveFile } = await import('../src/runs.js');
    const [run] = runs();
    const file = liveFile(run.id);
    const live = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...live, status: 'running', updatedAt: new Date(Date.now() - 5 * 60_000).toISOString() }));
    assert.equal(runs()[0].status, 'interrupted');
    fs.writeFileSync(file, JSON.stringify(live));
  });
  test('an aborted run is marked as such', async () => {
    const { readLive: liveOf, listRuns: runs } = await import('../src/runs.js');
    const before = new Set(runs().map((r) => r.id));
    await assert.rejects(() => runSuite({ apis: ['Second'], env: 'test', bail: false, live: undefined, test: undefined, tags: undefined, onProgress: () => { throw new Error('boom'); } }), /boom/);
    const aborted = runs().find((r) => !before.has(r.id));
    assert.equal(aborted.status, 'aborted');
    assert.match(liveOf(aborted.id).error, /boom/);
  });

  test('reports are written and old runs are pruned', () => {
    fs.rmSync(process.env.API_REPORTS_DIR, { recursive: true, force: true });
    for (let i = 0; i < 5; i++) {
      const r = JSON.parse(JSON.stringify(result));
      r.meta.startedAt = `2026-01-0${i + 1}T00:00:00.000Z`;
      writeReports(r, undefined, { keep: 3 });
    }
    const ids = listRuns().map((r) => r.id);
    assert.equal(ids.length, 3);
    assert.ok(ids[0].startsWith('2026-01-05'));
    const dir = path.join(process.env.API_REPORTS_DIR, ids[0]);
    assert.ok(fs.existsSync(path.join(dir, 'junit.xml')) && fs.existsSync(path.join(dir, 'report.html')));
    assert.match(fs.readFileSync(path.join(dir, 'junit.xml'), 'utf8'), /issue: HTTP 500 on bad input/);
    assert.deepEqual(pruneRuns(1).length, 2);
  });
  test('issues register groups the tests that document a root cause', () => {
    const groups = collectIssues();
    assert.deepEqual(groups.map((g) => g.issue), ['HTTP 500 on bad input']);
    assert.equal(groups[0].tests[0].lastStatus, 'failed');
  });
});

// ============================================================ export ============================================================
describe('export of a run', () => {
  const SEP = String.fromCharCode(0x2028); // a line separator inside a response must not break the embedded data
  const fakeRun = {
    meta: { schema: 2, status: 'finished', env: 'test', baseUrl: 'http://x', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 5, filters: {}, plan: [] },
    summary: { apis: 1, total: 2, passed: 1, failed: 1, errors: 0, skipped: 0, setupErrors: 0 },
    apis: [{ name: 'Evil API', file: 'e.json', tags: [], order: 1, tests: [
      { name: '=cmd|calc', scenario: 'positive', status: 'passed', durationMs: 3, assertions: [], request: { method: 'GET', url: 'http://x/a', headers: {} },
        response: { status: 200, headers: {}, durationMs: 3, body: { note: `</script><script>window.__pwn=1</script> <!-- ${SEP} end` } } },
      { name: 'multi, "quoted"\nline', scenario: 'negative', status: 'failed', durationMs: 4, issue: 'a root cause', assertions: [{ desc: 'status is 200', pass: false, message: 'got 500' }],
        request: { method: 'POST', url: 'http://x/b', headers: {}, body: { a: 1 } }, response: { status: 500, headers: {}, durationMs: 4, body: 'oops' } },
    ] }],
  };
  const reportsDir = process.env.API_REPORTS_DIR;
  const ID = '2026-01-01T00-00-00-000Z', RUNNING = '2026-01-02T00-00-00-000Z';
  const embedded = (html) => { const m = html.match(/<script id="osr-export-data" type="application\/json">([\s\S]*?)<\/script>/); assert.ok(m, 'data script present'); return m[1]; };

  before(() => {
    fs.mkdirSync(path.join(reportsDir, ID), { recursive: true });
    fs.writeFileSync(path.join(reportsDir, ID, 'results.json'), JSON.stringify(fakeRun));
    fs.mkdirSync(path.join(reportsDir, RUNNING), { recursive: true });
    fs.writeFileSync(path.join(reportsDir, RUNNING, 'results.json'), JSON.stringify({ ...fakeRun, meta: { ...fakeRun.meta, status: 'running', startedAt: '2026-01-02T00:00:00.000Z' } }));
    fs.writeFileSync(path.join(reportsDir, RUNNING, 'live.json'), JSON.stringify({ status: 'running', updatedAt: new Date().toISOString(), progress: { done: 1, total: 2 }, counts: {} }));
  });
  after(() => { for (const id of [ID, RUNNING]) fs.rmSync(path.join(reportsDir, id), { recursive: true, force: true }); });

  test('html: the viewer with the run embedded; hostile content cannot break out of the data block', async () => {
    const { toStandaloneHtml: html } = await import('../src/export.js');
    const page = html({ id: ID, entry: { id: ID, startedAt: fakeRun.meta.startedAt, env: 'test' }, run: fakeRun });
    const data = embedded(page);
    assert.equal(data.includes('<'), false, 'no "<" at all inside the data block');
    const parsed = JSON.parse(data);
    assert.deepEqual(parsed.run, fakeRun, 'the data survives the round trip unchanged');
    assert.equal(parsed.entry.status, 'finished');
    assert.ok(page.includes('window.__OSR_EXPORT__') && page.includes("'use strict'"), 'shim and the viewer application are both present');
    assert.ok(page.indexOf('osr-export-data') < page.indexOf("'use strict'"), 'data is defined before the viewer starts');
    assert.match(page, /<title>API Run Report 2026-01-01 00:00 UTC \(test\)<\/title>/);
  });

  test('csv: one row per test, Excel-safe', async () => {
    const { toCsv: csv } = await import('../src/export.js');
    const text = csv(fakeRun);
    assert.equal(text.charCodeAt(0), 0xFEFF, 'UTF-8 BOM so Excel reads accents');
    const lines = text.split('\r\n');
    assert.equal(lines[0].slice(1), 'API,Step,Scenario,Test,Status,Method,URL,HTTP status,Duration ms,Slow (warning),Failed checks,Error,Root cause (issue),Skip reason,Request body,Response body');
    const slowRun = JSON.parse(JSON.stringify(fakeRun));
    slowRun.apis[0].tests[0].perf = { ms: 3000, previousMs: 100, deltaMs: 2900, percent: 2900 };
    assert.ok(csv(slowRun).includes('3000 ms against 100 ms (+2900%)'), 'the performance warning has its own column');
    const limitRun = JSON.parse(JSON.stringify(fakeRun));
    limitRun.apis[0].tests[0].overLimit = { ms: 10585, limitMs: 10000 };
    assert.ok(csv(limitRun).includes('10585 ms, over its limit of 10000 ms'), 'a test over its own time limit is in the same warning column');
    assert.ok(lines[1].includes("'=cmd|calc"), 'a leading = is neutralised so the sheet never evaluates it');
    assert.ok(text.includes('"multi, ""quoted""\nline"'), 'commas, quotes and newlines are quoted');
    assert.ok(text.includes('status is 200 (got 500)') && text.includes('a root cause'));
  });

  test('exportRun writes the files, refuses a run that is still executing and a bad format', async () => {
    const { exportRun: exp } = await import('../src/export.js');
    const dir = path.join(tmp, 'exported');
    const files = exp({ run: ID, format: 'all', out: dir });
    assert.deepEqual(files.map((f) => path.basename(f.file)), [`OSR-API-run-${ID}.html`, `OSR-API-run-${ID}.csv`]);
    for (const f of files) assert.ok(fs.statSync(f.file).size > 100);
    assert.throws(() => exp({ run: RUNNING }), /still executing/);
    assert.throws(() => exp({ run: ID, format: 'pdf' }), /Unknown format/);
    assert.throws(() => exp({ run: 'no-such-run' }), /not found/);
    assert.throws(() => exp({ run: ID, format: 'all', out: path.join(dir, 'x.html') }), /must be a folder/);
  });
});

// ============================================================ prerequisite APIs run only the setup steps that are needed ============================================================
describe('prerequisite APIs: only the necessary setup steps run', () => {
  const fixtures = ['provider', 'dependent', 'dependentc', 'providerb'];
  const read = (n) => `{{vars.${n}}}`;
  const post = (name, extra = {}) => ({ name, method: 'POST', path: '/items', body: { name: 'x' }, expect: { status: 201 }, ...extra });
  const get = (name, extra = {}) => ({ name, method: 'GET', path: '/items', expect: { status: 200 }, ...extra });
  const bearer = { type: 'bearer', token: '{{vars.accessToken}}' };
  const setupNames = (o, api) => { const p = planRun(o); return p.testsFor(p.selected.find((e) => e.def.name === api)).map((i) => i.test.name); };
  let planRun;

  before(async () => {
    ({ planRun } = await import('../src/runner.js'));
    const write = (name, def) => fs.writeFileSync(path.join(process.env.API_APIS_DIR, `${name}.json`), JSON.stringify(def));
    write('provider', { name: 'Provider', order: 30, dependsOn: ['Auth'], auth: bearer, tests: [
      post('Step A stores a', { extract: { a: '$.id' } }),
      post('Step C reads a, stores c', { headers: { 'X-A': read('a') }, extract: { c: '$.id' } }),
      post('Step D stores d that nobody reads', { extract: { d: '$.id' } }),
      get('Read-back without a value to store'),
      post('Leaves data used by name', { provides: 'accounts the dependent APIs use by name' }),
      post('Rejected create stores nothing', { expect: { status: 400 }, extract: { e: '$.id' } }),
      post('Skipped step', { skip: 'blocked', extract: { f: '$.id' } }),
    ] });
    write('dependent', { name: 'Dependent', order: 40, dependsOn: ['Provider'], auth: bearer, tests: [get('Reads c', { headers: { 'X-C': read('c') } })] });
    write('dependentc', { name: 'DependentC', order: 41, dependsOn: ['Provider'], auth: bearer, tests: [get('Reads nothing of the provider')] });
    // an API's own settings read variables too: the globals of the API are resolved when it starts
    write('providerb', { name: 'ProviderB', order: 45, dependsOn: ['Provider'], auth: bearer, setVars: { fromD: 'v-{{vars.d}}' }, tests: [get('Reads the global', { headers: { 'X-V': read('fromD') } })] });
  });
  after(() => { for (const f of fixtures) fs.rmSync(path.join(process.env.API_APIS_DIR, `${f}.json`), { force: true }); });

  test('a prerequisite keeps a step only when a variable it stores is read later, or when the step provides data', () => {
    // Dependent reads c; c is stored by a step that reads a, so Step A stays too (transitive); the data step stays; the rest is left out
    assert.deepEqual(setupNames({ apis: ['Dependent'], dependencies: 'setup' }, 'Provider'), ['Step A stores a', 'Step C reads a, stores c', 'Leaves data used by name']);
    // nothing read at all: only the step that provides data
    assert.deepEqual(setupNames({ apis: ['DependentC'], dependencies: 'setup' }, 'Provider'), ['Leaves data used by name']);
    // a variable read by the API's own settings counts (here the global of ProviderB reads d)
    assert.deepEqual(setupNames({ apis: ['ProviderB'], dependencies: 'setup' }, 'Provider'), ['Step D stores d that nobody reads', 'Leaves data used by name']);
  });

  test('the pre-test keeps its token step, the planned APIs are the same, and "full" still runs every test of a prerequisite', () => {
    const p = planRun({ apis: ['DependentC'], dependencies: 'setup' });
    assert.equal(p.plan.find((a) => a.name === 'Auth').total, 1, 'the token step is never dropped');
    assert.deepEqual(p.plan.map((a) => a.name), ['Auth', 'Provider', 'DependentC']);
    assert.equal(p.plan.find((a) => a.name === 'Provider').setup, 1, 'the planned numbers follow the kept steps');
    assert.equal(setupNames({ apis: ['DependentC'], dependencies: 'full' }, 'Provider').length, 7, 'dependencies: full is not pruned');
  });

  test('the APIs that were asked for are never pruned (all of their tests, or the scenario\'s setup steps)', () => {
    assert.equal(setupNames({ apis: ['Provider'] }, 'Provider').length, 7);
    assert.ok(setupNames({ apis: ['Provider'], scenario: 'negative' }, 'Provider').includes('Step D stores d that nobody reads'), 'a negative run still runs every positive write of the API itself as a setup step');
  });

  test('"provides" must be a text and means nothing on a test that is not a positive setup step', () => {
    const lint = (provides, extra = {}) => lintSuite(
      [{ file: 'p.json', errors: [], def: { name: 'P', tags: [], tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 }, provides, ...extra }] } }],
      { config: { environments: { sat: { vars: {} } } } },
    ).filter((i) => /provides/.test(i.message));
    assert.deepEqual(lint('accounts used by name'), []);
    assert.equal(lint(true)[0].level, 'error', 'a flag without a reason is refused: the text documents why the step has to run');
    assert.equal(lint('')[0].level, 'error');
    assert.equal(lint('why', { expect: { status: 404 } })[0].level, 'warning', 'a negative test is never a setup step');
    assert.equal(lint('why', { skip: 'blocked' })[0].level, 'warning', 'nor a skipped one');
  });
});

// ============================================================ scenarios, names, pause / stop, starting from the viewer ============================================================
describe('run scope, names and control', () => {
  const readText = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const fixtures = ['slowctl', 'pollstop', 'tlsfail'];
  const names = (plan, api) => plan.find((a) => a.name === api);
  /** waits until pred(live.json) holds */
  async function waitLive(dir, pred, label) {
    for (let i = 0; i < 200; i++) {
      try { const live = readText(path.join(dir, 'live.json')); if (pred(live)) return live; } catch { /* not written yet */ }
      await sleepMs(50);
    }
    let last = ''; try { last = fs.readFileSync(path.join(dir, 'live.json'), 'utf8').slice(0, 400) + ' | control: ' + fs.readFileSync(path.join(dir, 'control.json'), 'utf8'); } catch (e) { last = String(e.message); }
    throw new Error(`timeout waiting for ${label}; last live: ${last}`);
  }

  before(() => {
    const write = (name, def) => fs.writeFileSync(path.join(process.env.API_APIS_DIR, `${name}.json`), JSON.stringify(def));
    write('slowctl', { name: 'Slowctl', order: 50, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: Array.from({ length: 6 }, (_, i) => ({ name: `Slow call ${i + 1}`, method: 'GET', path: '/slow?ms=300', expect: { status: 200 } })) });
    write('pollstop', { name: 'Pollstop', order: 60, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'Poll forever', method: 'GET', path: '/slow?ms=50', poll: { until: { '$.never': true }, intervalMs: 200, maxAttempts: 100 }, expect: { status: 200 } },
      { name: 'Never reached', method: 'GET', path: '/slow?ms=50', expect: { status: 200 } },
    ] });
  });
  after(() => { for (const f of fixtures) fs.rmSync(path.join(process.env.API_APIS_DIR, `${f}.json`), { force: true }); });

  test('planRun: the pre-test always runs first; scenario and setup steps decide the rest', async () => {
    const { planRun } = await import('../src/runner.js');
    const full = planRun({});
    assert.equal(full.plan[0].name, 'Auth');
    assert.equal(full.plan[0].role, 'pre-test');
    assert.equal(full.setupTotal, 0);

    const positive = planRun({ scenario: 'positive' });
    const positiveNames = positive.selected.flatMap((e) => positive.testsFor(e).map((i) => i.test.name));
    assert.ok(positiveNames.includes('Create item') && !positiveNames.includes('Wrong secret is rejected') && !positiveNames.includes('Unknown path is a negative scenario'));

    const negative = planRun({ scenario: 'negative' });
    const items = negative.testsFor(negative.selected.find((e) => e.def.name === 'Items'));
    const byName = Object.fromEntries(items.map((i) => [i.test.name, i.setup]));
    assert.equal(byName['Unknown path is a negative scenario'], false, 'a negative test is not a setup step');
    assert.equal(byName['Create item'], true, 'a create is a setup step of a negative run');
    assert.equal(byName['Delete returns an empty body'], true, 'a delete too');
    assert.equal('List shows the rename' in byName, false, 'a pure verification read is left out');
    assert.equal(names(negative.plan, 'Auth').setup, 1, 'only the token generation of the pre-test is a setup step');

    // one API on its own: its prerequisites run only their value-producing steps
    const second = planRun({ apis: ['Second'], dependencies: 'setup' });
    assert.deepEqual(second.plan.map((a) => `${a.role}:${a.name}`), ['pre-test:Auth', 'dependency:Items', 'selected:Second']);
    assert.equal(names(second.plan, 'Auth').total, 1);
    assert.deepEqual(second.testsFor(second.selected.find((e) => e.def.name === 'Items')).map((i) => i.test.name), ['Create item'], 'Second reads only itemId: the read-back that stores itemObj is not needed');
    assert.ok(planRun({ apis: ['Second'] }).total > second.total, 'dependencies: full runs all of them');
    assert.throws(() => planRun({ scenario: 'weird' }), /Unknown scenario/);
    assert.throws(() => planRun({ dependencies: 'some' }), /Unknown dependencies/);

    // the viewer shows progress per scenario tab, so every planned API says how many of its tests are positive and negative
    for (const run of [full, positive, negative, second]) {
      for (const a of run.plan) {
        assert.equal(a.positive + a.negative, a.total, `${a.name}: positive + negative = total`);
        assert.ok(Array.isArray(a.tags), `${a.name}: the plan carries the tags of the API (the viewer groups the APIs of a run by them)`);
      }
    }
    assert.equal(names(full.plan, 'Items').negative > 0 && names(full.plan, 'Items').positive > 0, true, 'a full run holds both kinds');
    assert.equal(names(positive.plan, 'Items').negative, 0, 'a positive run plans no negative test');
    assert.equal(names(negative.plan, 'Items').negative > 0, true);
    assert.equal(names(negative.plan, 'Items').positive, names(negative.plan, 'Items').setup, 'in a negative run the positive tests are the setup steps');
  });

  test('a single API runs on its own: its setup steps provide the variables', async () => {
    const r = await runSuite({ apis: ['Second'], scenario: 'positive', dependencies: 'setup', live: false });
    assert.equal(find(r, 'Second', 'Uses a variable from another API').status, 'passed');
    assert.equal(find(r, 'Items', 'Create item').setup, true);
    assert.equal(find(r, 'Auth', 'Get token').setup, true);
    assert.equal(find(r, 'Second', 'Uses a variable from another API').setup, undefined);
    assert.equal(r.apis.find((a) => a.name === 'Items').tests.length, 1, 'only the step whose value Second reads');
    assert.equal(r.meta.filters.scenario, 'positive');
    assert.equal(r.meta.filters.dependencies, 'setup');
  });

  test('run names: a suggestion for every run, stored in run.json, changeable', async () => {
    const { suggestRunName, cleanRunName, readRunInfo } = await import('../src/names.js');
    const { renameRun } = await import('../src/runs.js');
    const at = new Date(2026, 10, 4, 2, 46);
    assert.equal(suggestRunName({ scenario: 'all', env: 'sat', at }), 'Full run · All scenarios · sat · 4 Nov 02:46');
    assert.equal(suggestRunName({ apis: ['Statutory Reporting - Accounts', 'Journals'], scenario: 'negative', env: 'sat', at }), 'Accounts + Journals · Negative · sat · 4 Nov 02:46');
    assert.equal(suggestRunName({ apis: ['a', 'b', 'c', 'd'], scenario: 'positive', env: 'sat', at }), '4 APIs · Positive · sat · 4 Nov 02:46');
    assert.equal(cleanRunName('  My   run '), 'My run');
    assert.throws(() => cleanRunName('   '), /cannot be empty/);
    assert.throws(() => cleanRunName('x'.repeat(81)), /at most 80/);

    const dir = path.join(process.env.API_REPORTS_DIR, '2026-02-01T00-00-00-000Z');
    const r = await runSuite({ apis: ['Auth'], scenario: 'positive', live: { dir } });
    assert.match(r.meta.name, /^Auth · Positive · test · /);
    assert.deepEqual({ name: readRunInfo(dir).name, auto: readRunInfo(dir).auto }, { name: r.meta.name, auto: true });
    const entry = () => listRuns().find((x) => x.id === '2026-02-01T00-00-00-000Z');
    assert.equal(entry().name, r.meta.name);
    assert.equal(renameRun('2026-02-01T00-00-00-000Z', 'Smoke test  before release'), 'Smoke test before release');
    assert.deepEqual({ name: entry().name, auto: entry().nameAuto }, { name: 'Smoke test before release', auto: false });
    assert.throws(() => renameRun('no-such-run', 'x'), /not found/);
    const named = await runSuite({ apis: ['Auth'], scenario: 'positive', name: 'Chosen by the user', live: { dir: path.join(process.env.API_REPORTS_DIR, '2026-02-02T00-00-00-000Z') } });
    assert.equal(named.meta.name, 'Chosen by the user');
    for (const id of ['2026-02-01T00-00-00-000Z', '2026-02-02T00-00-00-000Z']) fs.rmSync(path.join(process.env.API_REPORTS_DIR, id), { recursive: true, force: true });
  });

  test('pause holds the run between two tests, resume continues it', async () => {
    const { writeControl } = await import('../src/control.js');
    const dir = path.join(process.env.API_REPORTS_DIR, '2026-02-03T00-00-00-000Z');
    const run = runSuite({ apis: ['Slowctl'], dependencies: 'setup', live: { dir } });
    await waitLive(dir, (l) => l.progress.done >= 2, 'two tests done');
    writeControl(dir, 'pause');
    const paused = await waitLive(dir, (l) => l.status === 'paused', 'paused');
    await sleepMs(900); // the test that was already on the wire may still finish; after that nothing may start
    const done = readText(path.join(dir, 'live.json')).progress.done;
    await sleepMs(900);
    const later = readText(path.join(dir, 'live.json'));
    assert.equal(later.status, 'paused');
    assert.equal(later.progress.done, done, 'no test starts while paused');
    assert.ok(done < paused.progress.total);
    writeControl(dir, 'resume');
    const result = await run;
    assert.equal(result.meta.status, 'finished');
    assert.equal(result.apis.find((a) => a.name === 'Slowctl').tests.length, 6, 'every test ran after the resume');
    assert.equal(readText(path.join(dir, 'live.json')).status, 'finished');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stop ends the run after the current test: status stopped, the rest is not run, not a failure', async () => {
    const { writeControl } = await import('../src/control.js');
    const dir = path.join(process.env.API_REPORTS_DIR, '2026-02-04T00-00-00-000Z');
    const run = runSuite({ apis: ['Slowctl'], dependencies: 'setup', live: { dir } });
    await waitLive(dir, (l) => l.progress.done >= 3, 'three tests done');
    writeControl(dir, 'stop');
    const result = await run;
    const ran = result.apis.find((a) => a.name === 'Slowctl').tests.length;
    assert.equal(result.meta.status, 'stopped');
    assert.ok(ran >= 2 && ran < 6, `stopped part way (ran ${ran} of 6)`);
    assert.equal(result.summary.failed + result.summary.errors, 0);
    assert.equal(readText(path.join(dir, 'live.json')).status, 'stopped');
    assert.equal(readText(path.join(dir, 'results.json')).meta.status, 'stopped');
    assert.equal(listRuns().find((x) => x.id === '2026-02-04T00-00-00-000Z').status, 'stopped');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stop also ends a test that is polling: it is skipped, not failed', async () => {
    const { writeControl } = await import('../src/control.js');
    const dir = path.join(process.env.API_REPORTS_DIR, '2026-02-05T00-00-00-000Z');
    const run = runSuite({ apis: ['Pollstop'], dependencies: 'setup', live: { dir } });
    const running = await waitLive(dir, (l) => l.current?.test === 'Poll forever', 'the polling test is running');
    assert.equal(running.current.scenario, 'positive', 'the live status says which scenario the running test belongs to (the viewer shows the right tab)');
    await sleepMs(500);
    writeControl(dir, 'stop');
    const result = await run;
    const tests = result.apis.find((a) => a.name === 'Pollstop').tests;
    assert.equal(result.meta.status, 'stopped');
    assert.deepEqual(tests.map((t) => `${t.name}:${t.status}`), ['Poll forever:skipped']);
    assert.match(tests[0].reason, /Stopped by the user/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a failing pre-test (no token) ends the run with a clear message instead of hundreds of unresolved variables', async () => {
    const dir = path.join(process.env.API_REPORTS_DIR, '2026-02-06T00-00-00-000Z');
    const before = process.env.STUB_SECRET;
    process.env.STUB_SECRET = 'wrong';
    try {
      await assert.rejects(() => runSuite({ apis: ['Second'], dependencies: 'setup', live: { dir } }), /Pre-test failed - Auth \/ Get token/);
    } finally { process.env.STUB_SECRET = before; }
    assert.equal(readText(path.join(dir, 'live.json')).status, 'aborted');
    assert.match(readText(path.join(dir, 'live.json')).error, /Nothing else was run/);
    assert.equal(readText(path.join(dir, 'results.json')).apis.length, 1, 'only the pre-test API was started');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('critical steps (the reporting entity / financial period creation): a failure ends the run right there', () => {
    const bearer = { type: 'bearer', token: '{{vars.accessToken}}' };
    const write = (name, def) => fs.writeFileSync(path.join(process.env.API_APIS_DIR, `${name}.json`), JSON.stringify(def));
    const cleanup = () => ['critA', 'critB'].forEach((n) => fs.rmSync(path.join(process.env.API_APIS_DIR, `${n}.json`), { force: true }));
    const REASON = 'Every other test works on this entity: without it the complete flow cannot run.';
    const defs = (critical) => {
      write('critA', { name: 'CritA', order: 50, dependsOn: ['Auth'], auth: bearer, tests: [critical, { name: 'After the critical step', method: 'GET', path: '/items', expect: { status: 200 } }, { name: 'Unknown path is negative', method: 'GET', path: '/missing', expect: { status: 404 } }] });
      write('critB', { name: 'CritB', order: 51, dependsOn: ['CritA'], auth: bearer, tests: [{ name: 'Another API', method: 'GET', path: '/items', expect: { status: 200 } }] });
    };
    const run = (options, id) => { const dir = path.join(process.env.API_REPORTS_DIR, id); return runSuite({ apis: ['CritA', 'CritB'], dependencies: 'setup', live: { dir }, ...options }).then((result) => ({ result, dir })); };

    test('a critical test that FAILS stops the run: status stopped, the failure is the result, nothing after it is started, and every view says so', async () => {
      defs({ name: 'Create the entity', critical: REASON, method: 'GET', path: '/missing', expect: { status: 200 } });
      try {
        const { result, dir } = await run({}, '2026-02-07T00-00-00-000Z');
        assert.equal(result.meta.status, 'stopped');
        assert.deepEqual(result.apis.map((a) => a.name), ['Auth', 'CritA'], 'the next API was never started');
        assert.deepEqual(result.apis.find((a) => a.name === 'CritA').tests.map((t) => `${t.name}:${t.status}`), ['Create the entity:failed'], 'no test after the critical one ran');
        assert.equal(result.summary.failed, 1);
        assert.equal(isGreen(result), false, 'the result is a failure');
        const cs = result.meta.criticalStop;
        assert.equal(cs.api, 'CritA'); assert.equal(cs.test, 'Create the entity'); assert.equal(cs.reason, REASON); assert.equal(cs.status, 'failed');
        assert.match(cs.why, /status/);
        assert.equal(cs.notRun, 3, 'the two later tests of the API and the whole next API were planned but not run');
        const live = readText(path.join(dir, 'live.json'));
        assert.equal(live.status, 'stopped'); assert.equal(live.criticalStop.test, 'Create the entity');
        assert.equal(readText(path.join(dir, 'results.json')).meta.criticalStop.test, 'Create the entity');
        assert.equal(listRuns().find((r) => r.id === '2026-02-07T00-00-00-000Z').criticalStop.api, 'CritA', 'the run list (viewer) knows it');
        const { summaryText } = await import('../src/reporter.js');
        assert.match(summaryText(result), /RUN STOPPED - critical step failed \[CritA\] Create the entity/);
        const out = writeReports(result, path.join(tmp, 'crit-report'));
        assert.match(fs.readFileSync(out.html, 'utf8'), /Run stopped: a critical step failed/);
        fs.rmSync(dir, { recursive: true, force: true });
      } finally { cleanup(); }
    });

    test('an ERROR in a critical test stops the run too (here an unresolved variable)', async () => {
      defs({ name: 'Create the entity', critical: REASON, method: 'GET', path: '/items', headers: { 'X-Id': '{{vars.neverStored}}' }, expect: { status: 200 } });
      try {
        const { result, dir } = await run({}, '2026-02-07T00-00-01-000Z');
        assert.equal(result.meta.status, 'stopped');
        assert.equal(result.meta.criticalStop.status, 'error');
        assert.match(result.meta.criticalStop.why, /Unresolved variable/);
        assert.equal(result.apis.find((a) => a.name === 'CritA').tests.length, 1);
        fs.rmSync(dir, { recursive: true, force: true });
      } finally { cleanup(); }
    });

    test('a critical test that PASSES changes nothing: the run goes on and finishes', async () => {
      defs({ name: 'Create the entity', critical: REASON, method: 'GET', path: '/items', expect: { status: 200 } });
      try {
        const { result, dir } = await run({}, '2026-02-07T00-00-02-000Z');
        assert.equal(result.meta.status, 'finished');
        assert.equal(result.meta.criticalStop, undefined);
        assert.equal(result.apis.find((a) => a.name === 'CritA').tests.length, 3);
        assert.equal(result.apis.some((a) => a.name === 'CritB'), true);
        assert.equal(readText(path.join(dir, 'live.json')).criticalStop, undefined);
        fs.rmSync(dir, { recursive: true, force: true });
      } finally { cleanup(); }
    });

    test('a critical step that only runs as a SETUP step (a negative run) stops the run as well', async () => {
      defs({ name: 'Create the entity', critical: REASON, method: 'GET', path: '/missing', expect: { status: 200 }, extract: { thingId: '$.id' } });
      try {
        const { result, dir } = await run({ scenario: 'negative' }, '2026-02-07T00-00-03-000Z');
        const tests = result.apis.find((a) => a.name === 'CritA').tests;
        assert.deepEqual(tests.map((t) => `${t.name}:${t.status}:${Boolean(t.setup)}`), ['Create the entity:failed:true']);
        assert.equal(result.meta.status, 'stopped');
        assert.equal(result.meta.criticalStop.test, 'Create the entity');
        fs.rmSync(dir, { recursive: true, force: true });
      } finally { cleanup(); }
    });

    test('validate: critical is a text, and a negative or skipped test with it is a warning', () => {
      const def = (extra) => ({ name: 'V', tags: [], tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 }, ...extra }] });
      const lint = (extra) => lintSuite([{ file: 'v.json', errors: [], def: def(extra) }]).filter((i) => /critical/.test(i.message));
      assert.deepEqual(lint({ critical: 'The flow needs it' }), []);
      assert.equal(lint({ critical: true })[0].level, 'error');
      assert.equal(lint({ critical: '  ' })[0].level, 'error');
      assert.equal(lint({ critical: 'x', expect: { status: 404 } })[0].level, 'warning');
      assert.equal(lint({ critical: 'x', skip: true })[0].level, 'warning');
      assert.deepEqual(validateApi(def({ critical: 'x' })), [], 'a known test key');
    });
  });

  test('a connection reset during the TLS handshake is retried even for a POST (nothing was sent yet)', async () => {
    const net = await import('node:net');
    const dead = net.createServer((socket) => socket.end()); // a clean close before the TLS handshake is done
    await new Promise((r) => dead.listen(0, '127.0.0.1', r));
    const file = path.join(process.env.API_APIS_DIR, 'tlsfail.json');
    fs.writeFileSync(file, JSON.stringify({ name: 'Tlsfail', order: 70, auth: 'none', tests: [{ name: 'Handshake dies', method: 'POST', url: `https://127.0.0.1:${dead.address().port}/x`, body: {}, expect: { status: 200 } }] }));
    try {
      const r = await runSuite({ apis: ['Tlsfail'], dependencies: 'setup', live: false });
      const t = find(r, 'Tlsfail', 'Handshake dies');
      assert.equal(t.status, 'error');
      assert.equal(t.networkRetries, 2);
    } finally { dead.close(); }
  });
});

describe('binary responses and random values', () => {
  const file = () => path.join(process.env.API_APIS_DIR, 'bin.json');
  after(() => fs.rmSync(file(), { force: true }));

  test('a PDF download is read as bytes: markers can be checked, the size is a rule, the report holds a summary, not garbage', async () => {
    fs.writeFileSync(file(), JSON.stringify({ name: 'Bin', order: 80, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'PDF is a PDF', method: 'GET', path: '/pdf', headers: { accept: 'application/pdf' },
        expect: { status: 200, headers: { 'content-type': { contains: 'application/pdf' }, 'content-disposition': { contains: 'attachment; filename=' } }, bodyContains: '%PDF-1.4', bytes: { gt: 2000, lt: 2100 } } },
      { name: 'PDF that must be huge fails on its size', method: 'GET', path: '/pdf', expect: { status: 200, bytes: { gt: 100000 } } },
      { name: 'Markers that are not there fail', method: 'GET', path: '/pdf', expect: { status: 200, bodyContains: '%%NOT-THERE' } },
      { name: 'Exact size', method: 'GET', path: '/pdf', expect: { status: 200, bytes: 2000 + 9 + 4 + 7 } },
      { name: 'A JSON response still has a size', method: 'GET', path: '/items', expect: { status: 200, bytes: { gt: 0 } } },
    ] }));
    const r = await runSuite({ apis: ['Bin'], dependencies: 'setup', live: false });
    const t = (n) => find(r, 'Bin', n);
    assert.equal(t('PDF is a PDF').status, 'passed');
    assert.equal(t('PDF that must be huge fails on its size').status, 'failed');
    assert.match(t('PDF that must be huge fails on its size').assertions.find((a) => !a.pass).message, /expected 2020 > 100000/);
    assert.equal(t('Markers that are not there fail').status, 'failed');
    assert.equal(t('Exact size').status, 'passed', 'bytes counts real bytes, not decoded characters');
    assert.equal(t('A JSON response still has a size').status, 'passed');
    const shown = t('PDF is a PDF').response.body;
    assert.equal(shown.binary, true);
    assert.equal(shown.bytes, 2020);
    assert.equal(shown.contentType, 'application/pdf');
    assert.equal(shown.startsWith, '%PDF-1.4....', 'the first 12 characters; bytes that are not printable show as dots');
    assert.equal(t('PDF is a PDF').response.bytes, 2020);
  });

  test('{{$randomDate}} is a real YYYY-MM-DD date and {{$randomBoolean}} is the text true or false', () => {
    const seen = new Set();
    for (let i = 0; i < 300; i++) {
      const d = resolve('{{$randomDate}}', { vars: {}, env: {}, config: {} });
      assert.match(d, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10), d, 'a calendar date that exists');
      assert.ok(d >= '2000-01-01' && d <= '2040-12-31');
      const b = resolve('{{$randomBoolean}}', { vars: {}, env: {}, config: {} });
      assert.equal(typeof b, 'string');
      seen.add(b);
    }
    assert.deepEqual([...seen].sort(), ['false', 'true']);
    assert.equal(resolve('x-{{$randomBoolean}}-{{$randomDate}}', { vars: {}, env: {}, config: {} }).startsWith('x-'), true);
  });

  test('poll works on a POST that only reads (a status query) when the test says so; a plain POST cannot poll', async () => {
    const withPoll = (poll) => ({ name: 'S', tests: [{ name: 'Status', method: 'POST', path: '/op', body: { id: 1 }, expect: { status: 200 }, poll }] });
    assert.match(validateApi(withPoll({ until: { '$.status': 'Success' } })).join(), /poll is only allowed on GET tests \(or on a POST that only reads/);
    assert.deepEqual(validateApi(withPoll({ until: { '$.status': 'Success' }, readOnly: true })), []);
    assert.match(validateApi({ name: 'S', tests: [{ name: 'Write', method: 'PUT', path: '/op', expect: { status: 200 }, poll: { until: { '$.a': 1 }, readOnly: true } }] }).join(), /poll is only allowed on GET tests/, 'a PUT never polls');
    const f = path.join(process.env.API_APIS_DIR, 'postpoll.json');
    fs.writeFileSync(f, JSON.stringify({ name: 'Postpoll', order: 90, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'Status by POST until Success', method: 'POST', path: '/op', body: { operationId: 'x' }, poll: { until: { '$.status': 'Success' }, intervalMs: 10, maxAttempts: 10, readOnly: true }, expect: { status: 200, body: { '$.status': 'Success' } } },
    ] }));
    try {
      state.polls = 0;
      const r = await runSuite({ apis: ['Postpoll'], dependencies: 'setup', live: false });
      const t = find(r, 'Postpoll', 'Status by POST until Success');
      assert.equal(t.status, 'passed');
      assert.equal(t.assertions[0].polls, 3, 'the same POST was sent three times');
    } finally { fs.rmSync(f, { force: true }); }
  });

  test('extract with pick "random" keeps one random element of a list result (an index still works, an empty list gives nothing)', async () => {
    const { extractValue } = await import('../src/execute.js');
    const response = { status: 200, headers: {}, json: { names: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }], none: [], one: 'x' } };
    const seen = new Set();
    for (let i = 0; i < 300; i++) seen.add(extractValue({ path: '$.names[*].name', pick: 'random' }, response));
    assert.deepEqual([...seen].sort(), ['a', 'b', 'c', 'd'], 'every element can be picked and nothing else');
    assert.equal(extractValue({ path: '$.names[*].name', pick: 2 }, response), 'c', 'a numeric pick is unchanged');
    assert.deepEqual(extractValue({ path: '$.names[*].name' }, response), ['a', 'b', 'c', 'd'], 'no pick keeps the list');
    assert.equal(extractValue({ path: '$.none', pick: 'random' }, response), undefined, 'an empty list gives no value');
    assert.equal(extractValue({ path: '$.one', pick: 'random' }, response), 'x', 'a value that is not a list is kept as it is');
    const errors = validateApi({ name: 'P', tests: [
      { name: 'ok', method: 'GET', path: '/x', expect: { status: 200 }, extract: { a: { path: '$.l', pick: 'random' }, b: { path: '$.l', pick: 1 } } },
      { name: 'bad', method: 'GET', path: '/x', expect: { status: 200 }, extract: { c: { path: '$.l', pick: 'first' } } },
    ] }, 'p.json');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /extract\.c\.pick must be an index .* or "random"/);
  });
});

describe('the viewer can start and control runs', () => {
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const runEntry = (id) => listRuns().find((r) => r.id === id);
  async function waitRun(id, pred, label) {
    for (let i = 0; i < 300; i++) { const e = runEntry(id); if (e && pred(e)) return e; await sleepMs(100); }
    throw new Error(`timeout waiting for ${label}`);
  }
  before(() => {
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'slowctl.json'), JSON.stringify({ name: 'Slowctl', order: 50, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: Array.from({ length: 8 }, (_, i) => ({ name: `Slow call ${i + 1}`, method: 'GET', path: '/slow?ms=300', expect: { status: 200 } })) }));
  });
  after(() => fs.rmSync(path.join(process.env.API_APIS_DIR, 'slowctl.json'), { force: true }));

  test('catalogue and preview: what can run, what a selection would run, an estimate', async () => {
    const { getCatalog, previewPlan } = await import('../src/viewer-api.js');
    const c = getCatalog();
    assert.equal(c.defaultEnv, 'test');
    assert.equal(c.preTest.api, 'Auth');
    assert.equal(c.apis.find((a) => a.name === 'Auth').preTest, true);
    const items = c.apis.find((a) => a.name === 'Items');
    assert.equal(items.tests, items.positive + items.negative);
    const p = previewPlan({ apis: ['Second'], scenario: 'positive' });
    assert.match(p.name, /^Second · Positive · test · /);
    assert.deepEqual(p.plan.map((a) => a.role), ['pre-test', 'dependency', 'selected']);
    assert.equal(p.total, p.plan.reduce((n, a) => n + a.total, 0));
    assert.ok(p.estimateMs > 0 && p.fullRun === false);
    assert.equal(previewPlan({}).fullRun, true);
    assert.throws(() => previewPlan({ apis: ['Nope'] }), (e) => e.status === 400 && /not found/.test(e.message));
    assert.throws(() => previewPlan({ scenario: 'weird' }), (e) => e.status === 400);
  });

  test('APIs tab data: every API with its tests and last results; one complete definition', async () => {
    const { getApiDetails, getApiDefinition } = await import('../src/viewer-api.js');
    const all = getApiDetails();
    assert.equal(all.find((a) => a.name === 'Auth').preTest, true);
    const items = all.find((a) => a.name === 'Items');
    assert.deepEqual(items.dependsOn, ['Auth']);
    assert.equal(items.counts.total, items.tests.length);
    assert.equal(items.counts.withIssue, 1);
    const byName = Object.fromEntries(items.tests.map((t) => [t.name, t]));
    assert.deepEqual({ m: byName['Create item'].method, sc: byName['Create item'].scenario, ex: byName['Create item'].extracts }, { m: 'POST', sc: 'positive', ex: ['itemId'] });
    assert.equal(byName['Unknown path is a negative scenario'].scenario, 'negative');
    assert.equal(byName['API defect with a documented root cause'].issue, 'HTTP 500 on bad input');
    assert.equal(byName['Skipped test'].skip, 'blocked');
    assert.equal(byName['Poll until Success'].poll, true);
    assert.equal(getApiDefinition('items.json').name, 'Items');
    assert.throws(() => getApiDefinition('../config.json'), (e) => e.status === 404);
    assert.throws(() => getApiDefinition('nope.json'), (e) => e.status === 404);
  });

  test('samples: the latest real request and response of every test (from the newest runs, bodies capped) plus the definition\'s request template', async () => {
    const { getApiSamples, capSampleBody, getApiDefinition } = await import('../src/viewer-api.js');
    // capping: short bodies stay as they are, long ones become the report's truncated format, an already truncated preview is cut too
    assert.deepEqual(capSampleBody({ a: 1 }), { a: 1 });
    assert.equal(capSampleBody(''), '');
    const longText = capSampleBody('x'.repeat(20000));
    assert.deepEqual([longText._truncated, longText.originalChars, longText.preview.length], [true, 20000, 8000]);
    const longJson = capSampleBody({ rows: 'y'.repeat(30000) });
    assert.equal(longJson._truncated, true);
    assert.equal(capSampleBody({ _truncated: true, originalChars: 99999, preview: 'z'.repeat(20000) }).preview.length, 8000);
    assert.equal(capSampleBody({ _truncated: true, originalChars: 99999, preview: 'z'.repeat(20000) }).originalChars, 99999);

    const id = '2026-03-01T00-00-00-000Z', dir = path.join(process.env.API_REPORTS_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({
      meta: { status: 'finished', startedAt: '2026-03-01T00:00:00.000Z', name: 'Sample run', plan: [] }, summary: { total: 2, passed: 2 },
      apis: [{ name: 'Items', file: 'items.json', tests: [
        { name: 'Create item', scenario: 'positive', status: 'passed', durationMs: 12, request: { method: 'POST', url: 'http://stub/items', headers: { authorization: '***' }, body: { name: 'a' } }, response: { status: 201, headers: {}, body: { id: 1 } } },
        { name: 'List shows the item', scenario: 'positive', status: 'passed', durationMs: 5, request: { method: 'GET', url: 'http://stub/items' }, response: { status: 200, headers: {}, body: [{ big: 'q'.repeat(30000) }] } },
        { name: 'Skipped test', scenario: 'positive', status: 'skipped', durationMs: 0 },
      ] }],
    }));
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ name: 'Sample run', auto: false, updatedAt: '2026-03-01T00:00:00.000Z' }));   // the name of a run lives in run.json
    try {
      const out = getApiSamples('items.json');
      const by = Object.fromEntries(out.samples.map((s) => [s.test, s]));
      assert.equal(out.api, 'Items');
      assert.equal(out.samples.length, getApiDefinition('items.json').tests.length, 'every test of the definition is listed');
      assert.deepEqual([by['Create item'].sample.runName, by['Create item'].sample.request.method, by['Create item'].sample.response.status, by['Create item'].sample.request.headers.authorization], ['Sample run', 'POST', 201, '***']);
      assert.equal(by['List shows the item'].sample.response.body._truncated, true, 'a long response body is capped');
      assert.equal(by['Skipped test'].sample, null, 'a test that sent nothing has no sample');
      assert.equal(by['Create item'].definition.method, 'POST', 'the definition\'s request template is always there');
      assert.equal(by['Create item'].scenario, 'positive');
      assert.throws(() => getApiSamples('nope.json'), (e) => e.status === 404);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('API groups (the tabs of the APIs view) come from config.groups: tag + name in tab order, junk and repeated tags are dropped, none = no tabs', async () => {
    const { getApiGroups } = await import('../src/viewer-api.js');
    const file = process.env.API_CONFIG_FILE, before = fs.readFileSync(file, 'utf8');
    try {
      assert.deepEqual(getApiGroups(), [], 'no groups configured: the viewer shows no tab strip');
      const cfg = JSON.parse(before);
      fs.writeFileSync(file, JSON.stringify({ ...cfg, groups: [{ tag: 'reporting-entity-apis', name: 'Reporting Entity APIs' }, { tag: 'template-entity-apis', name: ' Template Entity APIs ' }, { tag: 'reporting-entity-apis', name: 'Again' }, { tag: '', name: 'No tag' }, { tag: 'x' }, null, 'junk'] }));
      assert.deepEqual(getApiGroups(), [{ tag: 'reporting-entity-apis', name: 'Reporting Entity APIs' }, { tag: 'template-entity-apis', name: 'Template Entity APIs' }]);
      fs.writeFileSync(file, JSON.stringify({ ...cfg, groups: 'not a list' }));
      assert.deepEqual(getApiGroups(), []);
    } finally { fs.writeFileSync(file, before); }
  });

  test('startRun runs in its own process; only one run at a time; pause, resume, stop and rename work', async () => {
    const { startRun, controlRun, renameRunApi, activeRun } = await import('../src/viewer-api.js');
    await assert.rejects(() => startRun({ apis: ['Nope'] }), (e) => e.status === 400);
    await assert.rejects(() => startRun({ scenario: 'weird' }), (e) => e.status === 400);
    await assert.rejects(() => startRun({ apis: ['Auth'], name: '   ' === '' ? 'x' : '\u0001' }), (e) => e.status === 400 && /empty/.test(e.message));

    const started = await startRun({ apis: ['Slowctl'], scenario: 'positive' });
    assert.match(started.name, /^Slowctl · Positive · test · /);
    assert.equal(started.total, 9, 'the pre-test plus 8 tests');
    assert.equal(activeRun().id, started.id);
    await assert.rejects(() => startRun({ apis: ['Auth'] }), (e) => e.status === 409 && e.extra.id === started.id);

    await waitRun(started.id, (e) => e.progress?.done >= 2, 'two tests done');
    controlRun(started.id, 'pause');
    const paused = await waitRun(started.id, (e) => e.status === 'paused', 'paused');
    assert.equal(activeRun().status, 'paused', 'a paused run still blocks a second start');
    await sleepMs(800);
    const done = runEntry(started.id).progress.done;
    await sleepMs(700);
    assert.equal(runEntry(started.id).progress.done, done);
    assert.equal(renameRunApi(started.id, '  Renamed while paused ').name, 'Renamed while paused');
    controlRun(started.id, 'resume');
    await waitRun(started.id, (e) => e.status === 'running', 'running again');
    controlRun(started.id, 'stop');
    const stopped = await waitRun(started.id, (e) => e.status === 'stopped', 'stopped');
    assert.equal(stopped.name, 'Renamed while paused');
    assert.equal(stopped.nameAuto, false);
    assert.ok(stopped.progress.done < stopped.progress.total && paused.progress.total === 9);
    assert.equal(activeRun(), null);
    assert.throws(() => controlRun(started.id, 'pause'), (e) => e.status === 409);
    assert.throws(() => controlRun('no-such-run', 'pause'), (e) => e.status === 404);

    // and a complete run with a name of the user's own
    const second = await startRun({ apis: ['Second'], scenario: 'positive', name: 'My own name' });
    assert.equal(second.name, 'My own name');
    const fin = await waitRun(second.id, (e) => e.status === 'finished', 'finished');
    assert.deepEqual({ name: fin.name, auto: fin.nameAuto, failed: fin.summary.failed + fin.summary.errors }, { name: 'My own name', auto: false, failed: 0 });
    for (const id of [started.id, second.id]) fs.rmSync(path.join(process.env.API_REPORTS_DIR, id), { recursive: true, force: true });
  });

  test('the viewer server: plan and preview are readable, writes need the page itself (Origin + header + JSON)', async () => {
    const net = await import('node:net');
    const { spawn } = await import('node:child_process');
    const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'ui-server.js'), '--port', String(port), '--no-open'], { cwd: ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise((resolve, reject) => { child.stdout.on('data', (d) => /API run viewer/.test(String(d)) && resolve()); child.on('exit', () => reject(new Error('viewer exited'))); setTimeout(() => reject(new Error('viewer did not start')), 10000); });
      const base = `http://127.0.0.1:${port}`;
      const call = async (p, init = {}) => { const res = await fetch(base + p, init); return { status: res.status, body: await res.json().catch(() => ({})) }; };
      const info = (await call('/api/info')).body;
      assert.equal(info.version, 4);
      assert.ok(info.features.includes('control') && info.features.includes('plan') && info.canRun);
      assert.equal((await call('/api/plan')).body.apis.some((a) => a.name === 'Items'), true);
      assert.ok(info.features.includes('apis'));
      assert.equal((await call('/api/apis')).body.find((a) => a.file === 'items.json').tests.length > 5, true);
      assert.equal((await call('/api/apis/items.json')).body.name, 'Items');
      assert.deepEqual((await call('/api/groups')).body, [], 'the test workspace configures no group');
      const samples = (await call('/api/apis/items.json/samples')).body;
      assert.equal(samples.api, 'Items');
      assert.equal(samples.samples.length > 5, true);
      assert.equal((await call('/api/apis/nope.json/samples')).status, 404);
      assert.equal((await call('/api/apis/nope.json')).status, 404);
      const preview = (await call('/api/plan/preview?api=Second&scenario=negative')).body;
      assert.match(preview.name, /^Second · Negative/);
      assert.equal((await call('/api/plan/preview?scenario=weird')).status, 400);

      const good = { 'content-type': 'application/json', origin: base, 'x-viewer': '1' };
      const post = (headers, body = {}) => call('/api/runs', { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal((await post({ 'content-type': 'application/json' })).status, 403, 'no Origin');
      assert.equal((await post({ ...good, origin: 'http://evil.example' })).status, 403, 'foreign Origin');
      const noHeader = { ...good }; delete noHeader['x-viewer'];
      assert.equal((await post(noHeader)).status, 403, 'no custom header');
      assert.equal((await post({ ...good, 'content-type': 'text/plain' })).status, 403, 'not JSON');
      assert.equal((await post(good, { apis: ['Nope'] })).status, 400);
      assert.equal((await post(good, { groups: ['nope'] })).status, 400, 'a group that does not exist');
      assert.equal((await post(good, { groups: 'not a list' })).status, 400);
      assert.equal((await call('/api/plan/preview?group=nope')).status, 400);
      assert.ok(info.features.includes('group-runs'));
      assert.equal((await call('/api/runs/x', { method: 'PATCH', headers: good, body: JSON.stringify({ name: 'n' }) })).status, 404);
      assert.equal((await call('/api/runs', { method: 'DELETE', headers: good })).status, 405);
      // delete runs from the history: only from the viewer page itself, only runs of the suite, and the run is really gone afterwards
      assert.ok(info.features.includes('delete-runs'));
      const del = (headers, body) => call('/api/runs/delete', { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal((await del({ 'content-type': 'application/json' }, { ids: ['x'] })).status, 403, 'no Origin');
      assert.equal((await del(good, {})).status, 400, 'no ids');
      assert.equal((await del(good, { ids: 'all' })).status, 400, 'ids must be a list');
      assert.equal((await del(good, { ids: Array.from({ length: 501 }, (_, i) => `2025-01-01T00-00-00-${String(i).padStart(3, '0')}Z`) })).status, 400, 'at most 500 at once');
      const doomed = '2025-06-01T00-00-00-000Z', dir = path.join(process.env.API_REPORTS_DIR, doomed);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ meta: { schema: 2, status: 'finished', env: 'test', baseUrl: 'http://x', startedAt: '2025-06-01T00:00:00.000Z', durationMs: 5, filters: {}, plan: [] }, summary: { apis: 0, total: 0, passed: 0, failed: 0, errors: 0, skipped: 0, setupErrors: 0 }, apis: [] }));
      assert.equal((await call(`/api/runs/${doomed}`)).status, 200);
      const gone = (await del(good, { ids: [doomed, '../outside', 'latest', '2025-06-02T00-00-00-000Z'] })).body;
      assert.deepEqual(gone.deleted, [doomed]);
      assert.deepEqual(gone.skipped.map((s) => s.id), ['../outside', 'latest', '2025-06-02T00-00-00-000Z']);
      assert.equal(fs.existsSync(dir), false);
      assert.equal((await call(`/api/runs/${doomed}`)).status, 404);
    } finally { child.kill(); }
  });
});

// ============================================================ delete runs from the history ============================================================
describe('deleting runs from the history', () => {
  const reportsDir = process.env.API_REPORTS_DIR;
  const stamp = (startedAt) => startedAt.replace(/[:.]/g, '-');
  const fake = (startedAt, ms, status = 'finished') => ({
    meta: { schema: 2, status, env: 'test', baseUrl: 'http://x', startedAt, durationMs: 5, filters: {}, plan: [] },
    summary: { apis: 1, total: 1, passed: 1, failed: 0, errors: 0, skipped: 0, setupErrors: 0 },
    apis: [{ name: 'Del API', file: 'd.json', tags: [], order: 1, tests: [{ name: 'Del test', scenario: 'positive', status: 'passed', durationMs: ms, assertions: [], request: { method: 'GET', url: 'http://x/a', headers: {} }, response: { status: 200, headers: {}, durationMs: ms, body: {} } }] }],
  });
  const put = (id, run, live) => {
    const dir = path.join(reportsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(run));
    if (live) fs.writeFileSync(path.join(dir, 'live.json'), JSON.stringify(live));
    return dir;
  };
  const made = [];
  after(() => { for (const id of made) fs.rmSync(path.join(reportsDir, id), { recursive: true, force: true }); });

  test('finished, stopped and aborted runs go; a running or paused run, a stranger and a missing id are skipped with a reason', async () => {
    const { deleteRuns, listRuns: runs } = await import('../src/runs.js');
    const ids = { fin: '2025-03-01T00-00-00-000Z', stop: '2025-03-02T00-00-00-000Z', abort: '2025-03-03T00-00-00-000Z', run: '2025-03-04T00-00-00-000Z', pause: '2025-03-05T00-00-00-000Z' };
    made.push(...Object.values(ids));
    const beat = () => new Date().toISOString();
    put(ids.fin, fake('2025-03-01T00:00:00.000Z', 100));
    put(ids.stop, fake('2025-03-02T00:00:00.000Z', 100, 'stopped'), { status: 'stopped', updatedAt: beat() });
    put(ids.abort, fake('2025-03-03T00:00:00.000Z', 100, 'aborted'), { status: 'aborted', updatedAt: beat(), error: 'boom' });
    put(ids.run, fake('2025-03-04T00:00:00.000Z', 100, 'running'), { status: 'running', updatedAt: beat(), progress: { done: 1, total: 2 }, counts: {} });
    put(ids.pause, fake('2025-03-05T00:00:00.000Z', 100, 'running'), { status: 'paused', updatedAt: beat(), progress: { done: 1, total: 2 }, counts: {} });
    fs.mkdirSync(path.join(reportsDir, '2025-03-06T00-00-00-000Z'), { recursive: true });   // a folder of a run that is being launched: no results.json yet
    made.push('2025-03-06T00-00-00-000Z');
    const stranger = path.join(reportsDir, 'my-notes'); fs.mkdirSync(stranger, { recursive: true }); fs.writeFileSync(path.join(stranger, 'results.json'), '{}');

    const r = deleteRuns([ids.fin, ids.fin, ids.stop, ids.abort, ids.run, ids.pause, '2025-03-06T00-00-00-000Z', 'my-notes', '../x', '', 42, null, '2025-03-07T00-00-00-000Z']);
    assert.deepEqual(r.deleted, [ids.fin, ids.stop, ids.abort], 'a duplicate id is handled once');
    const why = Object.fromEntries(r.skipped.map((s) => [s.id, s.reason]));
    assert.match(why[ids.run], /running: stop it first/);
    assert.match(why[ids.pause], /paused: stop it first/);
    assert.match(why['2025-03-06T00-00-00-000Z'], /no such run/, 'a run that is being launched is not touched');
    assert.match(why['my-notes'], /not a run of the suite/);
    assert.match(why['../x'], /not a run of the suite/);
    assert.match(why['2025-03-07T00-00-00-000Z'], /no such run/);
    assert.equal(r.skipped.length, 9);
    assert.ok(fs.existsSync(path.join(reportsDir, ids.run)) && fs.existsSync(path.join(reportsDir, ids.pause)) && fs.existsSync(stranger), 'what was refused is untouched');
    for (const id of [ids.fin, ids.stop, ids.abort]) assert.equal(fs.existsSync(path.join(reportsDir, id)), false);
    assert.deepEqual(runs().filter((x) => x.id.startsWith('2025-03')).map((x) => x.id).sort(), [ids.run, ids.pause]);
    fs.rmSync(stranger, { recursive: true, force: true });
  });

  test('a run that lost its heartbeat is deleted, unless its process is still alive', async () => {
    const { deleteRuns } = await import('../src/runs.js');
    const { spawnSync } = await import('node:child_process');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;                      // a process that existed and has ended
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    const alive = '2025-04-01T00-00-00-000Z', gone = '2025-04-02T00-00-00-000Z';
    made.push(alive, gone);
    put(alive, fake('2025-04-01T00:00:00.000Z', 100, 'running'), { status: 'running', updatedAt: old, pid: process.pid, progress: { done: 1, total: 2 }, counts: {} });
    put(gone, fake('2025-04-02T00:00:00.000Z', 100, 'running'), { status: 'running', updatedAt: old, pid: dead, progress: { done: 1, total: 2 }, counts: {} });
    const r = deleteRuns([alive, gone]);
    assert.deepEqual(r.deleted, [gone]);
    assert.match(r.skipped[0].reason, new RegExp(`process \\(pid ${process.pid}\\) is still alive`));
    assert.ok(fs.existsSync(path.join(reportsDir, alive)));
  });

  test('reports/latest follows: deleting the newest run shows the one before it, deleting the last one removes the mirror', async () => {
    const { deleteRuns } = await import('../src/runs.js');
    const a = '2099-05-01T00:00:00.000Z', b = '2099-05-02T00:00:00.000Z', c = '2099-05-03T00:00:00.000Z';   // newer than every other run of this test file: they are the ones the mirror must pick
    made.push(stamp(a), stamp(b), stamp(c));
    for (const at of [a, b, c]) writeReports(fake(at, 100));
    const latest = path.join(reportsDir, 'latest');
    const startedAt = () => JSON.parse(fs.readFileSync(path.join(latest, 'results.json'), 'utf8')).meta.startedAt;
    assert.equal(startedAt(), c);
    deleteRuns([stamp(a)]);
    assert.equal(startedAt(), c, 'an older run was deleted: the mirror still shows the newest');
    deleteRuns([stamp(c)]);
    assert.equal(startedAt(), b, 'the newest run was deleted: the mirror shows the newest run that is left');
    assert.ok(fs.existsSync(path.join(latest, 'report.html')) && fs.existsSync(path.join(latest, 'junit.xml')));
    assert.deepEqual(fs.readdirSync(latest).filter((f) => f.endsWith('.tmp')), []);
    // every other run folder of this test file goes too: nothing is left to mirror
    const left = fs.readdirSync(reportsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^\d{4}-/.test(e.name)).map((e) => e.name);
    deleteRuns(left);
    assert.equal(fs.existsSync(latest), false, 'no run is left: the mirror is removed too');
  });

  test('the first run in a NEW environment rebuilds its baseline without opening the big result files of the other environments', async () => {
    const { rebuildBaseline } = await import('../src/baseline.js');
    const a = '2025-08-01T00:00:00.000Z', b = '2025-08-02T00:00:00.000Z', c = '2025-08-03T00:00:00.000Z';
    made.push(stamp(a), stamp(b), stamp(c));
    const other = fake(a, 7000); other.meta.env = 'other-env';
    const mine = fake(b, 1234); mine.meta.env = 'mine-env';
    const old = fake(c, 555); old.meta.env = 'mine-env';   // an old run without live.json: it has to be read to know its environment
    put(stamp(a), other, { status: 'finished', env: 'other-env', updatedAt: new Date().toISOString() });
    put(stamp(b), mine, { status: 'finished', env: 'mine-env', updatedAt: new Date().toISOString() });
    put(stamp(c), old);
    const opened = [];
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => { if (String(file).endsWith('results.json')) opened.push(path.basename(path.dirname(String(file)))); return read(file, ...rest); };
    let built;
    try { built = rebuildBaseline('mine-env'); } finally { fs.readFileSync = read; }
    assert.ok(!opened.includes(stamp(a)), 'the results of another environment were not opened (its live.json already says which one it is)');
    assert.deepEqual(Object.fromEntries(Object.entries(built).map(([k, v]) => [k, { ms: v.ms, runId: v.runId }])), { 'Del API::Del test': { ms: 555, runId: stamp(c) } }, 'newest passing run of THIS environment wins; both runs of it were used');
    assert.deepEqual(rebuildBaseline('no-run-has-this-env'), {}, 'an environment without runs gets an empty baseline');
    for (const id of [stamp(a), stamp(b), stamp(c)]) fs.rmSync(path.join(reportsDir, id), { recursive: true, force: true });
  });

  test('what "slower than the previous run" compares with forgets a deleted run', async () => {
    const { saveBaseline, loadBaseline, slowerThanBefore } = await import('../src/baseline.js');
    const { deleteRunsApi } = await import('../src/viewer-api.js');
    const a = '2025-07-01T00:00:00.000Z', b = '2025-07-02T00:00:00.000Z';
    made.push(stamp(a), stamp(b));
    const first = fake(a, 1000), second = fake(b, 9000);
    writeReports(first); saveBaseline('test', first.apis, stamp(a), a);
    writeReports(second); saveBaseline('test', second.apis, stamp(b), b);
    const entry = () => loadBaseline('test').get('Del API::Del test');
    assert.deepEqual({ ms: entry().ms, runId: entry().runId }, { ms: 9000, runId: stamp(b) });
    assert.equal(slowerThanBefore(entry(), 12000), null, 'against the 9 s run, 12 s is not clearly slower');

    assert.deepEqual(deleteRunsApi([stamp(b)]).deleted, [stamp(b)]);
    assert.deepEqual({ ms: entry().ms, runId: entry().runId }, { ms: 1000, runId: stamp(a) }, 'the duration of the run that is left takes over');
    assert.ok(slowerThanBefore(entry(), 12000), 'now the same 12 s is a performance warning');

    deleteRunsApi([stamp(a)]);
    assert.equal(entry(), undefined, 'no run is left that passed this test: nothing to compare with');
    assert.throws(() => deleteRunsApi([]), /at least one run id/);
    assert.throws(() => deleteRunsApi('x'), /at least one run id/);
  });
});

// ============================================================ API groups: a run per group, side by side ============================================================
describe('API groups: a run per group, and runs of different groups side by side', () => {
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const runEntry = (id) => listRuns().find((r) => r.id === id);
  async function waitRun(id, pred, label) {
    for (let i = 0; i < 300; i++) { const e = runEntry(id); if (e && pred(e)) return e; await sleepMs(100); }
    throw new Error(`timeout waiting for ${label}`);
  }
  const slow = (name, order, tag) => ({ name, order, tags: [tag], dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: Array.from({ length: 6 }, (_, i) => ({ name: `Slow call ${i + 1}`, method: 'GET', path: '/slow?ms=300', expect: { status: 200 } })) });
  const cfgFile = () => process.env.API_CONFIG_FILE;
  let savedConfig;
  const dirs = [];
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    // three groups: A and B have one API each, C has none (a group that is waiting for its first API)
    fs.writeFileSync(cfgFile(), JSON.stringify({ ...JSON.parse(savedConfig), groups: [{ tag: 'grp-a', name: 'Group A' }, { tag: 'grp-b', name: 'Group B' }, { tag: 'grp-c', name: 'Group C' }] }));
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'ga-slow.json'), JSON.stringify(slow('GA Slow', 60, 'grp-a')));
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'gb-slow.json'), JSON.stringify(slow('GB Slow', 61, 'grp-b')));
  });
  after(() => {
    fs.writeFileSync(cfgFile(), savedConfig);
    for (const f of ['ga-slow', 'gb-slow']) fs.rmSync(path.join(process.env.API_APIS_DIR, `${f}.json`), { force: true });
    for (const r of listRuns()) if (r.filters?.group) dirs.push(r.id);   // the runs the CLI tests started
    for (const id of dirs) fs.rmSync(path.join(process.env.API_REPORTS_DIR, id), { recursive: true, force: true });
  });

  test('a group is a run of its own: its APIs plus the token pre-test, found by tag or by name, named after the group', async () => {
    const { planRun, defaultRunName } = await import('../src/runner.js');
    const a = planRun({ group: 'grp-a' });
    assert.deepEqual(a.plan.map((p) => [p.name, p.role]), [['Auth', 'pre-test'], ['GA Slow', 'selected']]);
    assert.deepEqual([a.groups, a.group.name, a.total], [['grp-a'], 'Group A', 8]);
    assert.equal(planRun({ group: 'group b' }).group.tag, 'grp-b', 'a name works too, in any case');
    assert.match(defaultRunName(a, {}), /^Group A · All scenarios · test · /);
    assert.deepEqual(planRun({}).groups, ['grp-a', 'grp-b'], 'a full run touches every group that has APIs');
    assert.deepEqual(planRun({ apis: ['GB Slow'] }).groups, ['grp-b'], 'selected APIs touch the groups they belong to; the token does not count');
    assert.throws(() => planRun({ group: 'nope' }), /Unknown group "nope"\. Available: grp-a \(Group A\), grp-b \(Group B\), grp-c \(Group C\)/);
    assert.throws(() => planRun({ group: 'grp-c' }), /Nothing to run: "Group C" has no APIs with tests yet/);
    assert.throws(() => planRun({ group: 'grp-a', scenario: 'negative' }), /Nothing to run: "Group A" has no negative tests/);
  });

  test('a group run executes only that group and records which groups it touches', async () => {
    const result = await runSuite({ group: 'grp-a', scenario: 'positive', live: false });
    assert.deepEqual(result.apis.map((a) => a.name), ['Auth', 'GA Slow']);
    assert.deepEqual([result.meta.groups, result.meta.filters.group, result.meta.filters.groupName], [['grp-a'], 'grp-a', 'Group A']);
    assert.match(result.meta.name, /^Group A · Positive · test · /);
    assert.ok(isGreen(result));
  });

  test('which runs may execute together: only those that share no group; a run of unknown groups blocks everything', async () => {
    const { groupsConflict, configuredGroups } = await import('../src/groups.js');
    assert.equal(groupsConflict(['grp-a'], ['grp-b']), false);
    assert.equal(groupsConflict(['grp-a'], ['grp-a', 'grp-b']), true);
    assert.equal(groupsConflict([], ['grp-b']), true);
    assert.equal(groupsConflict(undefined, ['grp-b']), true);
    assert.equal(groupsConflict(['grp-a'], []), true);
    assert.deepEqual(configuredGroups({ groups: [{ tag: 'x', name: 'X' }, { tag: 'x', name: 'again' }, { tag: '', name: 'blank' }, null] }), [{ tag: 'x', name: 'X' }]);
  });

  test('validate warns about an API without a group tag (a group run would leave it out); the token pre-test is exempt; no groups = no check', () => {
    const api = (name, tags) => ({ file: `${name}.json`, errors: [], def: { name, tags, tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 } }] } });
    const entries = [api('Auth', ['auth']), api('Tagged', ['x', 'grp-b']), api('Untagged', ['x'])];
    const config = { tokenRefresh: { api: 'Auth', test: 't' }, groups: [{ tag: 'grp-a', name: 'A' }, { tag: 'grp-b', name: 'B' }] };
    const tagIssues = (cfg) => lintSuite(entries, { config: cfg }).filter((i) => i.where === 'tags');
    assert.deepEqual(tagIssues(config).map((i) => [i.file, i.level]), [['Untagged.json', 'warning']]);
    assert.match(tagIssues(config)[0].message, /carries no group tag \(grp-a \| grp-b\)/);
    assert.deepEqual(tagIssues({ ...config, groups: undefined }), []);
  });

  test('run folders are reserved one by one: runs started in the same millisecond get different ids', async () => {
    const { allocateRunId } = await import('../src/runs.js');
    const at = new Date('2026-04-01T00:00:00.000Z');
    const ids = [allocateRunId(at), allocateRunId(at), allocateRunId(at)];
    dirs.push(...ids);
    assert.deepEqual(ids, ['2026-04-01T00-00-00-000Z', '2026-04-01T00-00-00-001Z', '2026-04-01T00-00-00-002Z']);
    assert.ok(ids.every((id) => fs.existsSync(path.join(process.env.API_REPORTS_DIR, id))));
  });

  test('the viewer: a group is previewed and started on its own; different groups execute side by side, the same group (or a full run) has to wait', async () => {
    const { getCatalog, previewPlan, startRun, startRuns, controlRun, activeRuns } = await import('../src/viewer-api.js');
    const stopAll = async (...ids) => {
      for (const id of ids) { try { controlRun(id, 'stop'); } catch { /* already over */ } }
      for (const id of ids) await waitRun(id, (e) => !['running', 'paused'].includes(e.status), 'the run to end');
    };

    // the catalogue lists the groups with the APIs and tests of their own (the shared token is not counted); an empty group says apis: 0
    const cat = getCatalog();
    assert.deepEqual(cat.groups.map((g) => [g.tag, g.apis, g.tests]), [['grp-a', 1, 6], ['grp-b', 1, 6], ['grp-c', 0, 0]]);
    assert.deepEqual(cat.activeRuns, []);

    // previews: one group; several groups at once (a parallel start takes as long as its slowest group, not the sum)
    const one = previewPlan({ group: 'grp-a', scenario: 'positive' });
    assert.deepEqual([one.group.tag, one.fullRun, one.groups], ['grp-a', false, ['grp-a']]);
    assert.match(one.name, /^Group A · Positive · test · /);
    const both = previewPlan({ groups: ['grp-a', 'grp-b'], scenario: 'positive' });
    assert.deepEqual([both.parallel, both.runs.length, both.total], [true, 2, both.runs[0].total + both.runs[1].total]);
    assert.equal(both.estimateMs, Math.max(both.runs[0].estimateMs, both.runs[1].estimateMs));
    assert.throws(() => previewPlan({ group: 'grp-c' }), (e) => e.status === 400 && /no APIs with tests yet/.test(e.message));
    assert.throws(() => previewPlan({ group: 'grp-a', apis: ['GB Slow'] }), (e) => e.status === 400 && /not both/.test(e.message));
    assert.throws(() => previewPlan({ groups: [] }), (e) => e.status === 400);
    assert.throws(() => previewPlan({ groups: ['nope'] }), (e) => e.status === 400 && /Unknown group/.test(e.message));

    // group A runs alone; everything that touches group A has to wait
    const a = await startRun({ group: 'grp-a', scenario: 'positive' });
    dirs.push(a.id);
    assert.deepEqual([a.group, a.groups], ['grp-a', ['grp-a']]);
    assert.deepEqual(activeRuns().map((r) => [r.id, r.groups]), [[a.id, ['grp-a']]]);
    await assert.rejects(() => startRun({ group: 'grp-a' }), (e) => e.status === 409 && e.extra.id === a.id && /same API group \(Group A\)/.test(e.message));
    await assert.rejects(() => startRun({ apis: ['GA Slow'] }), (e) => e.status === 409);
    await assert.rejects(() => startRun({}), (e) => e.status === 409, 'a full run touches every group');
    // a parallel start that includes the busy group is refused as a whole, whichever order the groups come in: the free group is not started either
    await assert.rejects(() => startRuns({ groups: ['grp-a', 'grp-b'] }), (e) => e.status === 409 && e.extra.id === a.id);
    await assert.rejects(() => startRuns({ groups: ['grp-b', 'grp-a'] }), (e) => e.status === 409 && e.extra.id === a.id);
    assert.equal(activeRuns().length, 1);

    // group B is free: it starts while A is still executing
    const b = await startRun({ group: 'grp-b', scenario: 'positive' });
    dirs.push(b.id);
    await waitRun(a.id, (e) => e.progress?.done >= 2, 'group A under way');
    assert.equal(runEntry(b.id).status, 'running', 'both groups execute at the same time');
    assert.deepEqual(activeRuns().map((r) => r.id).sort(), [a.id, b.id].sort());
    assert.deepEqual([runEntry(a.id).groups, runEntry(b.id).groups], [['grp-a'], ['grp-b']]);
    await assert.rejects(() => startRun({ group: 'grp-b' }), (e) => e.status === 409 && e.extra.id === b.id);
    controlRun(a.id, 'stop');                         // control is per run: stopping A leaves B alone
    await waitRun(a.id, (e) => e.status === 'stopped', 'A stopped');
    assert.equal(runEntry(b.id).status, 'running');
    assert.deepEqual(activeRuns().map((r) => r.id), [b.id]);
    await stopAll(b.id);
    assert.equal(activeRuns().length, 0);

    // a group that cannot run refuses the whole parallel start (and nothing of it was started)
    await assert.rejects(() => startRuns({ groups: ['grp-a', 'grp-c'] }), (e) => e.status === 400 && /Group C/.test(e.message));
    await assert.rejects(() => startRuns({ groups: [] }), (e) => e.status === 400);
    assert.equal(activeRuns().length, 0);

    // several groups at once: each is its own run, in its own folder, named after its group (a typed name goes in front)
    const out = await startRuns({ groups: ['grp-a', 'grp-b'], scenario: 'positive', name: 'Both' });
    out.runs.forEach((r) => dirs.push(r.id));
    assert.deepEqual(out.runs.map((r) => r.name), ['Both · Group A', 'Both · Group B']);
    assert.equal(new Set(out.runs.map((r) => r.id)).size, 2);
    const fin = await Promise.all(out.runs.map((r) => waitRun(r.id, (e) => e.status === 'finished', 'finished')));
    assert.deepEqual(fin.map((e) => e.summary.failed + e.summary.errors), [0, 0]);
    const { readRun } = await import('../src/runs.js');
    assert.deepEqual(out.runs.map((r) => readRun(r.id).apis.map((x) => x.name)), [['Auth', 'GA Slow'], ['Auth', 'GB Slow']]);
    assert.deepEqual(fin.map((e) => e.groups), [['grp-a'], ['grp-b']]);
  });

  test('the CLI: --parallel (or several --group) runs every group as its own run at the same time; a group without APIs is skipped, or refused when asked for', async () => {
    const { spawn } = await import('node:child_process');
    // asynchronous on purpose: the stub API lives in THIS process, which has to keep answering while the runs execute
    const cli = (args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], { cwd: ROOT, env: process.env });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', (code) => resolve({ code, out }));
    });
    const before = new Set(listRuns().map((r) => r.id));
    const par = await cli(['run', '--parallel', '--scenario', 'positive', '--quiet']);
    assert.equal(par.code, 0, par.out);
    assert.match(par.out, /2 groups, each its own run, at the same time/);
    assert.match(par.out, /Group C: no APIs yet, not run/);
    assert.match(par.out, /\[Group A\] .*Group A · Positive/);
    assert.match(par.out, /\[Group B\] .*Group B · Positive/);
    const fresh = listRuns().filter((r) => !before.has(r.id) && r.filters?.group);
    assert.deepEqual(fresh.map((r) => r.groups).sort(), [['grp-a'], ['grp-b']]);
    const [x, y] = fresh.map((r) => [Date.parse(r.startedAt), Date.parse(r.startedAt) + r.durationMs]);
    assert.ok(x[0] < y[1] && y[0] < x[1], `the two runs overlap in time: ${JSON.stringify([x, y])}`);
    assert.deepEqual(fresh.map((r) => r.summary.failed + r.summary.errors), [0, 0]);
    // the two runs finished at about the same moment: the "latest" mirror is one whole run, with no temporary file left behind
    const latest = path.join(process.env.API_REPORTS_DIR, 'latest');
    assert.ok(JSON.parse(fs.readFileSync(path.join(latest, 'results.json'), 'utf8')).meta.groups.length === 1);
    assert.deepEqual(fs.readdirSync(latest).filter((f) => f.endsWith('.tmp')), []);

    const asked = await cli(['run', '--group', 'grp-a', '--group', 'grp-c']);
    assert.equal(asked.code, 2);
    assert.match(asked.out, /Nothing to run: "Group C" has no APIs with tests yet/);
    const mixed = await cli(['run', '--parallel', '--api', 'GA Slow']);
    assert.equal(mixed.code, 2);
    assert.match(mixed.out, /do not combine/);
    const single = await cli(['run', '--group', 'Group A', '--scenario', 'positive', '--quiet']);   // one group: a normal run, found by its name
    assert.equal(single.code, 0, single.out);
    assert.match(single.out, /Group A · Positive · test · /);
  });
});

// ============================================================ environment headers ============================================================
describe('environment headers: a header sent with every request of an environment (X-Lonestar-Cmid of a "CM ON" tenant client)', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE;
  const bearer = { type: 'bearer', token: '{{vars.accessToken}}' };
  const whoami = (name, expectCmid, extra = {}) => ({ name, method: 'GET', path: '/whoami', ...extra, expect: { status: 200, body: { '$.cmid': expectCmid } } });
  let savedConfig;
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    const cfg = JSON.parse(savedConfig);
    cfg.environments.test.headers = { 'X-Lonestar-Cmid': '{{config.cmid}}' };   // the stub environment has vars.cmid = "5"
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
    const write = (f, def) => fs.writeFileSync(path.join(process.env.API_APIS_DIR, `${f}.json`), JSON.stringify(def));
    write('hdr-a', { name: 'HdrA', order: 70, dependsOn: ['Auth'], auth: bearer, tests: [
      whoami('An API without headers still sends the environment header', '5'),
      whoami('A test overrides the value (the name is not case sensitive)', '9', { headers: { 'x-lonestar-cmid': '9' } }),
      whoami('A test drops the header with null', null, { headers: { 'X-Lonestar-Cmid': null } }),
    ] });
    write('hdr-b', { name: 'HdrB', order: 71, dependsOn: ['Auth'], auth: bearer, headers: { 'x-lonestar-cmid': '7' }, tests: [
      whoami('The API header overrides the environment header', '7'),
      whoami('A test still wins over the API header', '8', { headers: { 'X-Lonestar-Cmid': '8' } }),
    ] });
    write('hdr-c', { name: 'HdrC', order: 72, dependsOn: ['Auth'], auth: bearer, headers: { 'X-Lonestar-Cmid': null }, tests: [
      whoami('An API can drop the environment header for all its tests', null),
    ] });
  });
  after(() => {
    fs.writeFileSync(cfgFile(), savedConfig);
    for (const f of ['hdr-a', 'hdr-b', 'hdr-c']) fs.rmSync(path.join(process.env.API_APIS_DIR, `${f}.json`), { force: true });
  });

  test('every request carries the environment header unless an API or a test overrides or drops it', async () => {
    const result = await runSuite({ apis: ['HdrA', 'HdrB', 'HdrC'], scenario: 'positive', live: false });
    const tests = result.apis.filter((a) => a.name.startsWith('Hdr')).flatMap((a) => a.tests);
    assert.equal(tests.length, 6);
    assert.deepEqual(tests.map((t) => t.status), Array(6).fill('passed'), JSON.stringify(tests.filter((t) => t.status !== 'passed').map((t) => [t.name, t.assertions?.filter((a) => !a.pass)])));
    // and the token request (the Auth API of the stub) is not a tenant call: it works with the environment header configured
    assert.equal(result.apis.find((a) => a.name === 'Auth').tests[0].status, 'passed');
  });

  test('validate checks the placeholders of the environment headers (a typo would fail every test of a run)', () => {
    const entries = [{ file: 'x.json', errors: [], def: { name: 'X', tags: [], tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 } }] } }];
    const lint = (headers, vars = { cmid: '1' }) => lintSuite(entries, { config: { environments: { sat: { vars, headers } } }, env: { SET: '1' } }).filter((i) => i.file === 'config/config.json');
    assert.deepEqual(lint({ 'X-Lonestar-Cmid': '{{config.cmid}}' }), []);
    assert.match(lint({ 'X-Lonestar-Cmid': '{{config.cmdi}}' })[0].message, /\{\{config\.cmdi\}\} is not defined in environments\.sat\.vars/);
    assert.equal(lint({ 'X-Lonestar-Cmid': '{{config.cmdi}}' })[0].level, 'error');
    assert.equal(lint({ 'X-Key': '{{env.NOT_SET}}' })[0].level, 'warning');
    assert.equal(lint({ 'X-Lonestar-Cmid': 1 })[0].level, 'error');
    assert.deepEqual(lint({ 'X-Key': '{{env.SET}}' }), []);
  });
});

// ============================================================ when: tests for one kind of environment ============================================================
describe('when: a test that only applies to one kind of environment (tenant with / without the client manager)', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE;
  const bearer = { type: 'bearer', token: '{{vars.accessToken}}' };
  let savedConfig;
  const setCm = (value) => {
    const cfg = JSON.parse(savedConfig);
    cfg.environments.test.vars = { ...cfg.environments.test.vars, ...(value === undefined ? {} : { cmEnabled: value }) };
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
  };
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'when-a.json'), JSON.stringify({ name: 'WhenA', order: 75, dependsOn: ['Auth'], auth: bearer, tests: [
      { name: 'Only on a tenant with the client manager (refused without the header)', method: 'GET', path: '/whoami', when: { cmEnabled: true }, headers: { 'X-Lonestar-Cmid': null }, expect: { status: 200 } },
      { name: 'Only on a tenant without it: the stub answers 404, so this fails when it runs', method: 'GET', path: '/missing', when: { cmEnabled: false }, expect: { status: 200 } },
      { name: 'Always', method: 'GET', path: '/whoami', expect: { status: 200 } },
      { name: 'Needs a variable no environment defines', method: 'GET', path: '/missing', when: { noSuchVar: true }, expect: { status: 200 } },
    ] }));
  });
  after(() => { fs.writeFileSync(cfgFile(), savedConfig); fs.rmSync(path.join(process.env.API_APIS_DIR, 'when-a.json'), { force: true }); });

  test('appliesHere compares the text of the config variable; a variable that is not defined never matches', async () => {
    const { appliesHere } = await import('../src/when.js');
    assert.equal(appliesHere({}, {}), true, 'no when: applies everywhere');
    assert.equal(appliesHere({ when: { cmEnabled: true } }, { cmEnabled: true }), true);
    assert.equal(appliesHere({ when: { cmEnabled: true } }, { cmEnabled: 'true' }), true, 'true and "true" are the same');
    assert.equal(appliesHere({ when: { cmEnabled: false } }, { cmEnabled: true }), false);
    assert.equal(appliesHere({ when: { cmEnabled: false } }, { cmEnabled: false }), true, 'false is a value, not "missing"');
    assert.equal(appliesHere({ when: { cmEnabled: true } }, {}), false, 'not defined: matches neither true nor false');
    assert.equal(appliesHere({ when: { cmEnabled: false } }, {}), false);
    assert.equal(appliesHere({ when: { a: 1, b: 'x' } }, { a: '1', b: 'x' }), true, 'all names must match');
    assert.equal(appliesHere({ when: { a: 1, b: 'x' } }, { a: '1', b: 'y' }), false);
  });

  test('the tests that do not fit the environment are not part of the plan, the counts or the run (not shown as skipped)', async () => {
    const { planRun } = await import('../src/runner.js');
    const { getCatalog } = await import('../src/viewer-api.js');
    setCm(true);
    const plan = planRun({ apis: ['WhenA'], scenario: 'all' });
    assert.equal(plan.plan.find((p) => p.name === 'WhenA').total, 2, 'the CM test and the one without when');
    assert.equal(getCatalog().apis.find((a) => a.name === 'WhenA').tests, 2, 'the run dialog counts only what runs');
    const result = await runSuite({ apis: ['WhenA'], scenario: 'all', live: false });
    const own = result.apis.find((a) => a.name === 'WhenA').tests;
    assert.deepEqual(own.map((t) => [t.name.slice(0, 24), t.status]), [['Only on a tenant with th', 'passed'], ['Always', 'passed']], 'the 404 test did not run: it would have failed');
    assert.equal(result.summary.skipped, 0);

    setCm(false);                                           // the other kind of tenant: the other test applies
    assert.deepEqual(planRun({ apis: ['WhenA'], scenario: 'all' }).plan.find((p) => p.name === 'WhenA').total, 2);
    const other = await runSuite({ apis: ['WhenA'], scenario: 'all', live: false });
    assert.deepEqual(other.apis.find((a) => a.name === 'WhenA').tests.map((t) => [t.name.slice(0, 24), t.status]), [['Only on a tenant without', 'failed'], ['Always', 'passed']]);

    setCm(undefined);                                       // an environment that does not define the variable: neither kind applies
    assert.equal(planRun({ apis: ['WhenA'], scenario: 'all' }).plan.find((p) => p.name === 'WhenA').total, 1, 'only "Always"');
  });

  test('validate: when must be an object of simple values, and a variable missing in an environment is a warning', () => {
    const def = (when) => ({ name: 'W', tags: [], tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 }, when }] });
    assert.deepEqual(validateApi(def({ cmEnabled: true })), []);
    for (const bad of ['yes', [], {}, { a: { b: 1 } }, { a: null }]) assert.match(validateApi(def(bad)).join('|'), /when must be an object/, JSON.stringify(bad));
    const entries = [{ file: 'w.json', errors: [], def: def({ cmEnabled: true }) }];
    const warn = (vars) => lintSuite(entries, { config: { environments: { sat: { vars } } } }).filter((i) => /when:/.test(i.message));
    assert.deepEqual(warn({ cmEnabled: true }), []);
    assert.match(warn({ cmid: '1' })[0].message, /\{\{config\.cmEnabled\}\} is missing in config environment\(s\): sat, so this test never runs there/);
  });
});

// ============================================================ expectRelease: the expectations of a release of the API under test ============================================================
describe('expectRelease: an environment of release 2026.09 judges a test by its stored expectations, every other environment by the normal expect', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE;
  const bearer = { type: 'bearer', token: '{{vars.accessToken}}' };
  let savedConfig;
  const setRelease = (value) => {
    const cfg = JSON.parse(savedConfig);
    cfg.environments.test.vars = { ...cfg.environments.test.vars, ...(value === undefined ? {} : { release: value }) };
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
  };
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'release-a.json'), JSON.stringify({ name: 'ReleaseA', order: 77, dependsOn: ['Auth'], auth: bearer, tests: [
      { name: 'The stub answers 404: the normal expect says 200, release 2026.09 says 404', method: 'GET', path: '/missing', expect: { status: 200 }, expectRelease: { '2026.09': { status: 404 } } },
      { name: 'Same on both: no entry for the release', method: 'GET', path: '/whoami', expect: { status: 200 } },
    ] }));
  });
  after(() => { fs.writeFileSync(cfgFile(), savedConfig); fs.rmSync(path.join(process.env.API_APIS_DIR, 'release-a.json'), { force: true }); });

  test('forRelease returns the test itself without an entry, and the same copy with the entry every time', async () => {
    const { forRelease, applicableTests } = await import('../src/when.js');
    const plain = { name: 'a', expect: { status: 200 } }, rel = { name: 'b', expect: { status: 200 }, expectRelease: { '2026.09': { status: 404 } } };
    assert.equal(forRelease(plain, '2026.09'), plain, 'no entry: the same object');
    assert.equal(forRelease(rel, undefined), rel, 'no release in the environment: the same object');
    assert.equal(forRelease(rel, '2026.08'), rel, 'another release: the normal expect');
    const a = forRelease(rel, '2026.09'), b = forRelease(rel, '2026.09');
    assert.equal(a, b, 'the same copy every time (the runner asks twice)');
    assert.deepEqual(a.expect, { status: 404 }); assert.deepEqual(rel.expect, { status: 200 }, 'the definition is not changed');
    assert.equal(a.name, 'b');
    assert.deepEqual(applicableTests({ tests: [plain, rel] }, { release: '2026.09' }).map((t) => t.expect.status), [200, 404]);
    assert.deepEqual(applicableTests({ tests: [plain, rel] }, { release: 2026.09 }).map((t) => t.expect.status), [200, 404], 'the release is compared as text');
    assert.deepEqual(applicableTests({ tests: [plain, rel] }, {}).map((t) => t.expect.status), [200, 200]);
  });

  test('a run in an environment of that release uses the stored expectations; without the release the same test fails', async () => {
    setRelease('2026.09');
    const on = await runSuite({ apis: ['ReleaseA'], scenario: 'all', live: false });
    assert.deepEqual(on.apis.find((a) => a.name === 'ReleaseA').tests.map((t) => t.status), ['passed', 'passed'], '404 is what release 2026.09 expects');
    setRelease(undefined);
    const off = await runSuite({ apis: ['ReleaseA'], scenario: 'all', live: false });
    assert.deepEqual(off.apis.find((a) => a.name === 'ReleaseA').tests.map((t) => t.status), ['failed', 'passed'], 'the normal expect (200) is strict again');
  });

  test('validate: expectRelease must be an object of complete expects; a release no environment has is a warning', () => {
    const def = (expectRelease) => ({ name: 'R', tags: [], tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 }, expectRelease }] });
    assert.deepEqual(validateApi(def({ '2026.09': { status: 404 } })), []);
    for (const bad of ['x', [], {}]) assert.match(validateApi(def(bad)).join('|'), /expectRelease must be an object/, JSON.stringify(bad));
    assert.match(validateApi(def({ '2026.09': { body: {} } })).join('|'), /must be a complete expect/);
    const entries = [{ file: 'r.json', errors: [], def: def({ '2026.09': { status: 404, body: { '$.x': { equals: 1 } }, nope: 1 } }) }];
    const msgs = (vars) => lintSuite(entries, { config: { environments: { sat: { vars } } } }).map((i) => i.message);
    assert.ok(msgs({ release: '2026.09' }).some((m) => /unknown expect key "nope" in expectRelease\["2026\.09"\]/.test(m)));
    assert.ok(!msgs({ release: '2026.09' }).some((m) => /no environment has vars\.release/.test(m)));
    assert.ok(msgs({ cmid: '1' }).some((m) => /no environment has vars\.release "2026\.09"/.test(m)));
  });
});

// ============================================================ assertion sets: Standard or a release judges the run, chosen per run or saved as the default ============================================================
describe('assertion sets: the run is judged by Standard or by a release (2026.09, 2026.11), chosen in the run or saved as the default', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE, defaultsFile = () => process.env.API_DEFAULTS_FILE;
  const readDefaults = () => JSON.parse(fs.readFileSync(defaultsFile(), 'utf8'));
  const clearDefaults = () => fs.rmSync(defaultsFile(), { force: true });
  const bearer = { type: 'bearer', token: '{{vars.accessToken}}' };
  const sets = setsLib;
  let savedConfig;
  /** The test environment's config: `release` = its own vars.release, `releases` = config.assertions.releases. */
  const setConfig = ({ release, releases = ['2026.09', '2026.11'] } = {}) => {
    const cfg = JSON.parse(savedConfig);
    cfg.assertions = { releases };
    cfg.environments.test.vars = { ...cfg.environments.test.vars, ...(release === undefined ? {} : { release }) };
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
  };
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    // positive in Standard (expects 200) but negative in 2026.09 (expects 404); one positive and one negative that no set changes
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'asrt-a.json'), JSON.stringify({ name: 'AsrtA', order: 78, dependsOn: ['Auth'], auth: bearer, tests: [
      { name: 'Flips', method: 'GET', path: '/missing', expect: { status: 200 }, expectRelease: { '2026.09': { status: 404 } } },
      { name: 'Positive everywhere', method: 'GET', path: '/whoami', expect: { status: 200 } },
      { name: 'Negative everywhere', method: 'GET', path: '/missing', expect: { status: 404 } },
    ] }));
    clearDefaults();
  });
  after(() => { fs.writeFileSync(cfgFile(), savedConfig); fs.rmSync(path.join(process.env.API_APIS_DIR, 'asrt-a.json'), { force: true }); clearDefaults(); });

  test('the sets that can be chosen: config.assertions.releases first, then the release of each environment; Standard is always first', () => {
    const cfg = { assertions: { releases: ['2026.09', '2026.11', '2026.09', 'standard', '', 'bad value!'] }, environments: { a: { vars: { release: '2027.01' } }, b: { vars: { release: '2026.11' } }, c: {} } };
    assert.deepEqual(sets.releasesOf(cfg), ['2026.09', '2026.11', '2027.01'], 'no duplicates, no blank, no "standard", no odd names');
    assert.deepEqual(sets.releasesOf({}), []);
    const apis = [{ def: { tests: [{ name: 'a', expect: { status: 200 }, expectRelease: { '2026.09': { status: 404 } } }, { name: 'b', expect: { status: 200 } }] } }];
    assert.deepEqual(sets.assertionSets(cfg, apis).map((s) => [s.id, s.label, s.tests]), [['standard', 'Standard', 2], ['2026.09', '2026.09', 1], ['2026.11', '2026.11', 0], ['2027.01', '2027.01', 0]],
      'tests = how many have their own expectations in the set (Standard: all of them)');
  });

  test('which set a run uses: its own choice, then the saved default, then the environment\'s release, then Standard', () => {
    clearDefaults();
    const cfg = { assertions: { releases: ['2026.09', '2026.11'] }, environments: {} };
    const emea = { vars: { release: '2026.09' } }, sat = { vars: {} };
    const resolve = (asked, envCfg) => sets.resolveAssertions({ asked, config: cfg, envCfg });
    assert.deepEqual(resolve(undefined, sat), { set: 'standard', release: null, source: 'standard' });
    assert.deepEqual(resolve(undefined, emea), { set: '2026.09', release: '2026.09', source: 'environment' }, 'an environment of a release judges by it, as before the choice existed');
    assert.deepEqual(resolve('2026.11', emea), { set: '2026.11', release: '2026.11', source: 'run' });
    assert.deepEqual(resolve('standard', emea), { set: 'standard', release: null, source: 'run' }, 'Standard can be chosen where the environment has a release');
    for (const none of [undefined, null, '', 'default']) assert.equal(resolve(none, sat).source, 'standard', `"${none}" is not a choice`);
    assert.throws(() => resolve('2030.01', sat), /Unknown assertion set "2030\.01"\. Available: standard, 2026\.09, 2026\.11/, 'a set that does not exist is an error, never a silent fallback');

    sets.saveDefault('2026.11', cfg);
    assert.deepEqual(resolve(undefined, emea), { set: '2026.11', release: '2026.11', source: 'default' }, 'the saved default beats the environment\'s release');
    assert.deepEqual(resolve(undefined, sat), { set: '2026.11', release: '2026.11', source: 'default' }, 'and applies to every environment');
    assert.equal(resolve('2026.09', sat).source, 'run', 'the run\'s own choice beats the saved default');
    sets.saveDefault('standard', cfg);
    assert.deepEqual(resolve(undefined, emea), { set: 'standard', release: null, source: 'default' }, 'Standard can be the saved default too');
    sets.saveDefault('2026.11', cfg);
    const removed = { assertions: { releases: ['2026.09'] }, environments: {} };
    assert.equal(sets.savedDefault(removed), undefined, 'a default whose release left the config is ignored');
    assert.equal(sets.resolveAssertions({ config: removed, envCfg: emea }).source, 'environment');
    clearDefaults();
  });

  test('saving the default: validated, other keys of the file stay, null clears it, an unreadable file is ignored', () => {
    clearDefaults();
    const cfg = { assertions: { releases: ['2026.09', '2026.11'] }, environments: {} };
    assert.equal(sets.saveDefault('2026.09', cfg), '2026.09');
    assert.deepEqual(readDefaults(), { assertions: '2026.09' });
    assert.equal(sets.savedDefault(cfg), '2026.09');
    assert.throws(() => sets.saveDefault('nope', cfg), /Unknown assertion set "nope"/);
    assert.deepEqual(readDefaults(), { assertions: '2026.09' }, 'a refused value changes nothing');
    fs.writeFileSync(defaultsFile(), JSON.stringify({ assertions: '2026.09', other: 1 }));
    assert.equal(sets.saveDefault(null, cfg), null);
    assert.deepEqual(readDefaults(), { other: 1 }, 'clearing removes the choice only');
    fs.writeFileSync(defaultsFile(), JSON.stringify({ assertions: '2026.11' }));
    assert.equal(sets.saveDefault('', cfg), null);
    assert.equal(fs.existsSync(defaultsFile()), false, 'nothing left in the file: the file is removed');
    fs.writeFileSync(defaultsFile(), '{broken');
    assert.equal(sets.savedDefault(cfg), undefined);
    assert.equal(sets.saveDefault('2026.11', cfg), '2026.11', 'a broken file is replaced');
    assert.deepEqual(readDefaults(), { assertions: '2026.11' });
    clearDefaults();
  });

  test('withRelease: the release of the chosen set is what the tests see, no release for Standard; the run name never names the set', async () => {
    assert.deepEqual(sets.withRelease({ cmid: '1', release: '2026.09' }, { set: 'standard', release: null }), { cmid: '1' }, 'Standard hides the environment\'s own release');
    assert.deepEqual(sets.withRelease({ cmid: '1' }, { set: '2026.11', release: '2026.11' }), { cmid: '1', release: '2026.11' });
    assert.deepEqual(sets.withRelease(undefined, undefined), {});
    assert.equal(sets.assertionsLabel, undefined, 'the label of a set is not built for names any more');
    const { suggestRunName } = await import('../src/names.js');
    const at = new Date(2026, 10, 4, 2, 46);
    // the set that judges a run is shown as a chip in the run header, never in the name (the user, 2026-12-08)
    assert.equal(suggestRunName({ scenario: 'all', env: 'sat', assertions: '2026.09', at }), 'Full run · All scenarios · sat · 4 Nov 02:46');
    assert.equal(suggestRunName({ scenario: 'all', versions: ['v1'], env: 'sat', assertions: '2026.11', at }), 'Full run · All scenarios · V1 · sat · 4 Nov 02:46');
    assert.equal(suggestRunName({ scenario: 'all', env: 'sat', assertions: null, at }), 'Full run · All scenarios · sat · 4 Nov 02:46');
  });

  test('the plan follows the set: a test whose release expectation is an error is negative there, so the counts of the scenarios change', async () => {
    const { previewPlan } = await import('../src/viewer-api.js');
    const mine = (p) => p.plan.find((a) => a.role === 'selected').total;
    const counts = (assertions) => {
      const of = (scenario) => previewPlan({ apis: ['AsrtA'], scenario, assertions });
      return { positive: mine(of('positive')), negative: mine(of('negative')), all: mine(of('all')), set: of('all').assertions.set };
    };
    clearDefaults(); setConfig({});
    assert.deepEqual(counts('standard'), { positive: 2, negative: 1, all: 3, set: 'standard' });
    assert.deepEqual(counts('2026.09'), { positive: 1, negative: 2, all: 3, set: '2026.09' });
    assert.deepEqual(counts('2026.11'), { positive: 2, negative: 1, all: 3, set: '2026.11' }, '2026.11 has no recorded expectations yet: the same numbers as Standard');
    assert.equal(counts(undefined).set, 'standard', 'nothing chosen, nothing saved, no release in the environment');
    assert.equal(previewPlan({ apis: ['AsrtA'], assertions: '2026.09' }).assertions.release, '2026.09');
    assert.throws(() => previewPlan({ apis: ['AsrtA'], assertions: '2030.01' }), (e) => e.status === 400 && /Unknown assertion set/.test(e.message));
    assert.throws(() => previewPlan({ apis: ['AsrtA'], assertions: 5 }), (e) => e.status === 400);

    setConfig({ release: '2026.09' });                                                       // an environment of that release
    assert.deepEqual(counts(undefined), { positive: 1, negative: 2, all: 3, set: '2026.09' }, 'unchanged for an environment that has its own release');
    assert.deepEqual(counts('standard'), { positive: 2, negative: 1, all: 3, set: 'standard' }, 'a choice beats it');
    sets.saveDefault('standard', JSON.parse(fs.readFileSync(cfgFile(), 'utf8')));
    assert.equal(counts(undefined).set, 'standard', 'the saved default beats the environment\'s release');
    clearDefaults(); setConfig({});
  });

  test('the catalogue of the viewer: counts for the chosen environment and set, the sets with their tests, the saved default and the set of each environment', async () => {
    const { getCatalog, setDefaultAssertions } = await import('../src/viewer-api.js');
    clearDefaults(); setConfig({});
    const mine = (c) => c.apis.find((a) => a.name === 'AsrtA');
    let c = getCatalog({ assertions: 'standard' });
    assert.deepEqual([mine(c).positive, mine(c).negative, c.assertions.selected], [2, 1, 'standard']);
    c = getCatalog({ assertions: '2026.09' });
    assert.deepEqual([mine(c).positive, mine(c).negative, c.assertions.selected], [1, 2, '2026.09']);
    assert.deepEqual(c.assertions.sets.map((s) => s.id), ['standard', '2026.09', '2026.11']);
    assert.equal(c.assertions.sets.find((s) => s.id === '2026.09').tests, 1);
    assert.equal(c.assertions.sets.find((s) => s.id === '2026.11').tests, 0);
    assert.deepEqual([c.assertions.saved, c.assertions.byEnv], [null, { test: 'standard' }]);
    assert.throws(() => getCatalog({ env: 'nope' }), (e) => e.status === 400 && /Unknown environment/.test(e.message));
    assert.throws(() => getCatalog({ assertions: '2030.01' }), (e) => e.status === 400);
    setConfig({ release: '2026.09' });
    assert.equal(getCatalog().assertions.byEnv.test, '2026.09', 'the set an environment uses when nothing is chosen');
    assert.equal(getCatalog().assertions.selected, '2026.09');
    setConfig({});

    // "Set as default": saved for every environment, answered like the catalogue, null goes back to "as configured"
    const info = setDefaultAssertions('2026.09');
    assert.deepEqual([info.saved, readDefaults()], ['2026.09', { assertions: '2026.09' }]);
    assert.equal(getCatalog().assertions.selected, '2026.09', 'a catalogue without a choice uses the saved default');
    assert.equal(getCatalog({ assertions: 'standard' }).assertions.selected, 'standard');
    assert.equal(setDefaultAssertions(null).saved, null);
    assert.equal(fs.existsSync(defaultsFile()), false);
    assert.throws(() => setDefaultAssertions('2030.01'), (e) => e.status === 400 && /Unknown assertion set/.test(e.message));
    assert.throws(() => setDefaultAssertions(5), (e) => e.status === 400);
    clearDefaults();
  });

  test('a run is judged by the chosen set: pass / fail, the scenario selection, the name and the recorded choice all follow it', async () => {
    clearDefaults(); setConfig({});
    const statuses = (r) => r.apis.find((a) => a.name === 'AsrtA').tests.map((t) => `${t.name}:${t.status}`);
    const std = await runSuite({ apis: ['AsrtA'], scenario: 'all', live: false, assertions: 'standard' });
    assert.deepEqual(statuses(std), ['Flips:failed', 'Positive everywhere:passed', 'Negative everywhere:passed'], 'the stub answers 404, Standard expects 200');
    assert.deepEqual(std.meta.assertions, { set: 'standard', release: null, source: 'run' });
    assert.doesNotMatch(std.meta.name, /assertions/, 'the name never mentions the set');
    const r09 = await runSuite({ apis: ['AsrtA'], scenario: 'all', live: false, assertions: '2026.09' });
    assert.deepEqual(statuses(r09), ['Flips:passed', 'Positive everywhere:passed', 'Negative everywhere:passed'], '404 is what 2026.09 expects');
    assert.deepEqual(r09.meta.assertions, { set: '2026.09', release: '2026.09', source: 'run' });
    assert.doesNotMatch(r09.meta.name, /2026\.09|assertions/, 'a release run is not named after its release either: the run header shows the set as a chip');
    assert.match(r09.meta.name, / · test · /);
    assert.equal(isGreen(r09), true);
    const r11 = await runSuite({ apis: ['AsrtA'], scenario: 'all', live: false, assertions: '2026.11' });
    assert.deepEqual(statuses(r11), statuses(std), '2026.11 has no recorded expectations: judged like Standard');
    assert.equal(r11.meta.assertions.set, '2026.11');
    assert.doesNotMatch(r11.meta.name, /2026\.11|assertions/);

    const negNames = async (assertions) => (await runSuite({ apis: ['AsrtA'], scenario: 'negative', live: false, assertions })).apis.find((a) => a.name === 'AsrtA').tests.map((t) => t.name);
    assert.deepEqual(await negNames('standard'), ['Negative everywhere']);
    assert.deepEqual(await negNames('2026.09'), ['Flips', 'Negative everywhere'], 'the scenario of a test follows the set');

    await assert.rejects(runSuite({ apis: ['AsrtA'], live: false, assertions: '2030.01' }), /Unknown assertion set "2030\.01"/);

    setConfig({ release: '2026.09' });
    const own = await runSuite({ apis: ['AsrtA'], scenario: 'all', live: false });
    assert.deepEqual([own.apis.find((a) => a.name === 'AsrtA').tests.map((t) => t.status), own.meta.assertions.source], [['passed', 'passed', 'passed'], 'environment'], 'no choice: the environment\'s own release, as before');
    const over = await runSuite({ apis: ['AsrtA'], scenario: 'all', live: false, assertions: 'standard' });
    assert.deepEqual([over.apis.find((a) => a.name === 'AsrtA').tests[0].status, over.meta.assertions.source], ['failed', 'run'], 'the choice beats the environment\'s release');
    setConfig({});
  });

  test('the run list keeps the choice a run was judged by; a run from before the choice existed has none', () => {
    const id = '2026-04-01T00-00-00-000Z', old = '2026-04-01T00-00-01-000Z';
    const write = (rid, meta) => { const dir = path.join(process.env.API_REPORTS_DIR, rid); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ meta: { status: 'finished', startedAt: '2026-04-01T00:00:00.000Z', env: 'test', ...meta }, summary: { total: 1, passed: 1 }, apis: [] })); };
    write(id, { assertions: { set: '2026.09', release: '2026.09', source: 'run' } }); write(old, {});
    try {
      const runs = listRuns();
      assert.deepEqual(runs.find((r) => r.id === id).assertions, { set: '2026.09', release: '2026.09', source: 'run' });
      assert.equal(runs.find((r) => r.id === old).assertions, undefined);
    } finally { for (const rid of [id, old]) fs.rmSync(path.join(process.env.API_REPORTS_DIR, rid), { recursive: true, force: true }); }
  });

  test('validate: a release listed in config.assertions.releases needs no environment of that release; any other release is still a warning', () => {
    const entries = [{ file: 'r.json', errors: [], def: { name: 'R', tags: [], tests: [
      { name: 't1', method: 'GET', path: '/x', expect: { status: 200 }, expectRelease: { '2026.11': { status: 404 } } },
      { name: 't2', method: 'GET', path: '/x', expect: { status: 200 }, expectRelease: { '2026.09': { status: 404 } } },
    ] } }];
    const msgs = (config) => lintSuite(entries, { config }).map((i) => i.message).filter((m) => /no environment has vars\.release/.test(m));
    const listed = msgs({ assertions: { releases: ['2026.11'] }, environments: { sat: { vars: {} } } });
    assert.equal(listed.length, 1);
    assert.match(listed[0], /expectRelease\["2026\.09"\].*config\.assertions\.releases does not list it/);
    assert.equal(msgs({ assertions: { releases: ['2026.09', '2026.11'] }, environments: { sat: { vars: {} } } }).length, 0);
    assert.equal(msgs({ environments: { sat: { vars: { release: '2026.09' } } } }).length, 1, 'only the environment\'s release counts without the list');
  });

  test('the command line: --assertions chooses the set, an unknown set is refused', async () => {
    clearDefaults(); setConfig({});
    const { spawn } = await import('node:child_process');
    // asynchronous on purpose: the stub API lives in this process, a blocking spawnSync would stop it from answering
    const run = (...args) => new Promise((resolveRun) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'run', '--api', 'AsrtA', '--deps', 'setup', '--no-report', ...args], { env: process.env });
      let stdout = '', stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('close', (status) => resolveRun({ status, stdout, stderr }));
    });
    const on = await run('--assertions', '2026.09');
    assert.equal(on.status, 0, on.stdout + on.stderr);
    assert.match(on.stdout, / · test · /, 'the run name is printed');
    assert.doesNotMatch(on.stdout, /2026\.09 assertions/, 'the name does not name the set (the exit status shows which set judged the run)');
    const std = await run('--assertions', 'standard');
    assert.notEqual(std.status, 0, 'Standard expects 200 where the stub answers 404');
    const bad = await run('--assertions', '2030.01');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout + bad.stderr, /Unknown assertion set "2030\.01"/);
  });
});

describe('a poll with several final statuses (Success or Completed) and a second read that must give the same answer', () => {
  const file = () => path.join(process.env.API_APIS_DIR, 'pollfinal.json');
  before(() => {
    fs.writeFileSync(file(), JSON.stringify({ name: 'PollFinal', order: 76, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'Poll until the update is finished', method: 'GET', path: '/op-final', poll: { until: { '$.status': { in: ['Success', 'Completed'] } }, abortOn: { '$.status': 'Failed' }, intervalMs: 10, maxAttempts: 10 }, expect: { status: 200, body: { '$.status': { in: ['Success', 'Completed'] } } }, extract: { finalStatus: '$.status' } },
      { name: 'Asked again: the same answer', method: 'GET', path: '/op-final', expect: { status: 200, body: { '$.status': '{{vars.finalStatus}}' } } },
    ] }));
  });
  after(() => fs.rmSync(file(), { force: true }));
  test('the poll stops at Completed (the exact word Success never comes) and the second read is compared with it', async () => {
    state.finalPolls = 0;
    const result = await runSuite({ apis: ['PollFinal'], scenario: 'all', live: false });
    const tests = result.apis.find((a) => a.name === 'PollFinal').tests;
    assert.deepEqual(tests.map((t) => t.status), ['passed', 'passed'], JSON.stringify(tests.map((t) => t.assertions?.filter((a) => !a.pass))));
    assert.equal(tests[0].assertions.find((a) => a.polls).polls, 3, 'Running, Running, Completed');
  });
});

describe('environments: the one chosen in the run dialog decides the base URL, the login client and the production confirmation', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE;
  let savedConfig;
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    const cfg = JSON.parse(savedConfig);
    cfg.environments.alt = { label: 'Alt (A1)', baseUrl, envPrefix: 'ALT_', vars: { cmEnabled: true } };                  // its own login client: ALT_STUB_SECRET; a CM tenant
    cfg.environments.locked = { label: 'Locked (L1)', baseUrl, production: true, vars: { cmEnabled: false } };             // production by flag, not by name; a Non CM tenant
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
  });
  after(() => { fs.writeFileSync(cfgFile(), savedConfig); delete process.env.ALT_STUB_SECRET; });
  const withSecrets = async (vars, fn) => {
    const saved = { STUB_SECRET: process.env.STUB_SECRET, ALT_STUB_SECRET: process.env.ALT_STUB_SECRET };
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  const login = (result) => result.apis.find((a) => a.name === 'Auth').tests.find((t) => t.name === 'Get token');

  test('helpers: the production flag wins over the name, a prefix selects (and never falls back), the label falls back to the key', async () => {
    const { isProduction, envFor, labelOf } = await import('../src/environments.js');
    const config = { environments: { prod1: { production: false }, plain: { production: true }, sat: {} } };
    assert.equal(isProduction('prod1', config), false, 'the flag says no although the name says prod');
    assert.equal(isProduction('plain', config), true);
    assert.equal(isProduction('sat', config), false);
    assert.equal(isProduction('production', {}), true, 'without a flag the name decides, as before');
    const source = { OSR_CLIENT_ID: 'sat-id', APAC_OSR_CLIENT_ID: 'apac-id', APAC_OSR_SCOPE: 's' };
    assert.equal(envFor({}, source), source, 'no prefix: the variables as they are');
    assert.deepEqual(envFor({ envPrefix: 'APAC_' }, source), { OSR_CLIENT_ID: 'apac-id', OSR_SCOPE: 's' });
    assert.deepEqual(envFor({ envPrefix: 'EMEA_' }, source), {}, 'a prefix with nothing behind it finds nothing: the SAT client is NOT used instead');
    assert.equal(labelOf('apac', { label: 'APAC (Q10)' }), 'APAC (Q10)');
    assert.equal(labelOf('apac', {}), 'apac');
  });

  test('{{env.X}} reads the prefixed variable of the chosen environment, and only that one', async () => {
    const own = await withSecrets({ STUB_SECRET: 'wrong', ALT_STUB_SECRET: 'good' }, () => runSuite({ env: 'alt', apis: ['Auth'], scenario: 'all', live: false }));
    assert.equal(own.meta.env, 'alt');
    assert.equal(login(own).status, 'passed', 'the stub only accepts ALT_STUB_SECRET here: the prefixed client was used for the login');
    // without ALT_STUB_SECRET the login cannot even be built: the unprefixed (SAT) secret is never used for another environment (the pre-test failure stops the run)
    await assert.rejects(
      () => withSecrets({ STUB_SECRET: 'good', ALT_STUB_SECRET: undefined }, () => runSuite({ env: 'alt', apis: ['Auth'], scenario: 'all', live: false })),
      (e) => /Pre-test failed/.test(e.message) && /Unresolved variable/.test(e.message) && /STUB_SECRET/.test(e.message),
    );
    const plain = await withSecrets({ STUB_SECRET: 'good', ALT_STUB_SECRET: 'wrong' }, () => runSuite({ env: 'test', apis: ['Auth'], scenario: 'all', live: false }));
    assert.equal(login(plain).status, 'passed', 'an environment without a prefix keeps reading STUB_SECRET');
  });

  test('a production environment needs its name as confirmation, in the engine and in the viewer (nothing is sent before)', async () => {
    const hits = state.issued;
    await assert.rejects(() => runSuite({ env: 'locked', apis: ['Auth'], live: false }), (e) => /production environment/.test(e.message) && /--confirm-env locked/.test(e.message));
    await assert.rejects(() => runSuite({ env: 'locked', confirmEnv: 'alt', apis: ['Auth'], live: false }), /production environment/);
    assert.equal(state.issued, hits, 'the refused runs sent no login request');
    const ok = await runSuite({ env: 'locked', confirmEnv: 'locked', apis: ['Auth'], scenario: 'all', live: false });
    assert.equal(login(ok).status, 'passed');
    const { startRun, getCatalog, previewPlan } = await import('../src/viewer-api.js');
    await assert.rejects(() => startRun({ env: 'locked', apis: ['Auth'] }), (e) => e.status === 400 && /confirmEnv/.test(e.message));
    await assert.rejects(() => startRun({ env: 'locked', confirmEnv: 'wrong', apis: ['Auth'] }), (e) => e.status === 400);
    const envs = Object.fromEntries(getCatalog().environments.map((x) => [x.name, x]));
    assert.deepEqual([envs.test.production, envs.alt.production, envs.locked.production], [false, false, true]);
    assert.deepEqual([envs.alt.label, envs.locked.label, envs.test.label], ['Alt (A1)', 'Locked (L1)', 'test']);
    const p = previewPlan({ apis: ['Auth'], env: 'locked' });
    assert.deepEqual([p.env, p.envLabel, p.production, p.baseUrl], ['locked', 'Locked (L1)', true, baseUrl]);
  });

  test('CM On / Off: the environment says it, a run records it, the run list falls back to the current setting for older runs, and every place shows it', async () => {
    const { cmEnabledOf, cmText } = await import('../src/environments.js');
    assert.deepEqual([{ vars: { cmEnabled: true } }, { vars: { cmEnabled: 'true' } }, { vars: { cmEnabled: false } }, { vars: {} }, {}, undefined].map(cmEnabledOf), [true, true, false, null, null, null]);
    assert.deepEqual([cmText(true), cmText(false), cmText(null), cmText(undefined)], ['CM On', 'CM Off', '', '']);

    // the run records the kind of tenant it ran against (the new run panel and the run list show it from there)
    const on = await withSecrets({ STUB_SECRET: 'good', ALT_STUB_SECRET: 'good' }, () => runSuite({ env: 'alt', apis: ['Auth'], scenario: 'all', live: false }));
    const off = await withSecrets({ STUB_SECRET: 'good', ALT_STUB_SECRET: 'good' }, () => runSuite({ env: 'locked', confirmEnv: 'locked', apis: ['Auth'], scenario: 'all', live: false }));
    assert.deepEqual([on.meta.cmEnabled, off.meta.cmEnabled], [true, false]);

    // the New run panel: every environment of the catalog and the preview of a run carry it
    const { getCatalog, previewPlan } = await import('../src/viewer-api.js');
    const envs = Object.fromEntries(getCatalog().environments.map((x) => [x.name, x]));
    assert.deepEqual([envs.alt.cmEnabled, envs.locked.cmEnabled], [true, false]);
    assert.equal(previewPlan({ apis: ['Auth'], env: 'alt' }).cmEnabled, true);
    assert.equal(previewPlan({ apis: ['Auth'], env: 'locked' }).cmEnabled, false);

    // the run list: what the run recorded wins; an older run (nothing recorded) shows the environment's CURRENT setting and says so; an environment that is gone shows nothing
    const dir = process.env.API_REPORTS_DIR;
    const ids = { recorded: '2026-04-01T00-00-00-000Z', older: '2026-04-02T00-00-00-000Z', gone: '2026-04-03T00-00-00-000Z' };
    const fake = (id, meta) => { fs.mkdirSync(path.join(dir, id), { recursive: true }); fs.writeFileSync(path.join(dir, id, 'results.json'), JSON.stringify({ meta: { schema: 2, status: 'finished', baseUrl: 'http://x', startedAt: id.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z/, 'T$1:$2:$3.$4Z'), durationMs: 1, filters: {}, plan: [], ...meta }, summary: { apis: 0, total: 0, passed: 0, failed: 0, errors: 0, skipped: 0, setupErrors: 0 }, apis: [] })); };
    try {
      fake(ids.recorded, { env: 'alt', cmEnabled: false });        // recorded Non CM although the environment is CM today: the run keeps what it saw
      fake(ids.older, { env: 'alt' });
      fake(ids.gone, { env: 'no-longer-there' });
      const { listRuns } = await import('../src/runs.js');
      const byId = Object.fromEntries(listRuns().map((r) => [r.id, r]));
      assert.deepEqual([byId[ids.recorded].cmEnabled, byId[ids.recorded].cmFromConfig], [false, undefined]);
      assert.deepEqual([byId[ids.older].cmEnabled, byId[ids.older].cmFromConfig], [true, true]);
      assert.deepEqual([byId[ids.gone].cmEnabled, byId[ids.gone].cmFromConfig], [null, undefined]);
    } finally { for (const id of Object.values(ids)) fs.rmSync(path.join(dir, id), { recursive: true, force: true }); }

    // the static report and the console summary say it too
    const { toHtml, summaryText } = await import('../src/reporter.js');
    assert.match(toHtml(on), /Environment: <b>alt<\/b> <span class="cm on"[^>]*>[^<]*CM On<\/span>/);
    assert.match(toHtml(off), /class="cm off"[^>]*>[^<]*CM Off<\/span>/);
    assert.match(summaryText(on), /^Env: alt \(CM On\) \|/);
    assert.match(summaryText(off), /^Env: locked \(CM Off\) \|/);
    assert.match(summaryText({ ...on, meta: { ...on.meta, cmEnabled: undefined } }), /^Env: alt \| /, 'a run that did not record it shows no mark');

    // the viewer draws the mark in the run list, the run header, the New run panel (badge, dropdown, summary line) - and the exported file is the same page
    const ui = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
    for (const [where, pattern] of [['run list', /class="envp">\$\{esc\(r\.env\)\}<\/span>\$\{cmBadge\(r\.cmEnabled/], ['run header', /cmBadge\(r\?\.cmEnabled \?\? meta\?\.cmEnabled/], ['New run badge', /cmBadge\(e\?\.cmEnabled\)/], ['New run dropdown', /' · CM On'/], ['New run summary', /cmBadge\(cmpEnvObj\(\)\?\.cmEnabled/]]) {
      assert.match(ui, pattern, `the CM On / Off mark is missing in the ${where}`);
    }
  });

  test('validate warns for every variable an environment with its own login lacks (and says its full name)', () => {
    const entries = [{ file: 'x.json', errors: [], def: { name: 'X', tags: [], tests: [{ name: 't', method: 'POST', path: '/x', form: { client_secret: '{{env.OSR_CLIENT_SECRET}}' }, expect: { status: 200 } }] } }];
    const lint = (env) => lintSuite(entries, { config: { defaultEnv: 'sat', environments: { sat: {}, apac: { envPrefix: 'APAC_' } } }, env }).filter((i) => i.file === 'config/config.json');
    const missing = lint({ OSR_CLIENT_SECRET: 'x' });
    assert.equal(missing.length, 1);
    assert.equal(missing[0].level, 'warning');
    assert.match(missing[0].message, /APAC_OSR_CLIENT_SECRET/);
    assert.deepEqual(lint({ OSR_CLIENT_SECRET: 'x', APAC_OSR_CLIENT_SECRET: 'y' }), []);
  });
});

describe('an on-demand group (the Smoke Suite): left out of the full run, run when it is asked for', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE;
  const apiFile = () => path.join(process.env.API_APIS_DIR, 'ondemand.json');
  let savedConfig;
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    const cfg = JSON.parse(savedConfig);
    cfg.groups = [{ tag: 'regression', name: 'Regression' }, { tag: 'smoke', name: 'Smoke Suite', standalone: true }];
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'regr.json'), JSON.stringify({ name: 'Regr', order: 5, dependsOn: ['Auth'], tags: ['regression'], auth: 'none', tests: [{ name: 'A', method: 'GET', path: '/missing', expect: { status: 404 } }] }));
    fs.writeFileSync(apiFile(), JSON.stringify({ name: 'OnDemand', order: 6, dependsOn: ['Auth'], tags: ['smoke'], auth: 'none', tests: [{ name: 'S', method: 'GET', path: '/missing', expect: { status: 404 } }] }));
  });
  after(() => { fs.writeFileSync(cfgFile(), savedConfig); fs.rmSync(apiFile(), { force: true }); fs.rmSync(path.join(process.env.API_APIS_DIR, 'regr.json'), { force: true }); });
  const names = (o) => planRun(o).plan.map((a) => a.name);
  let planRun;
  before(async () => { ({ planRun } = await import('../src/runner.js')); });

  test('the full run and a group run leave it out; naming the group, the tag or the API runs it', () => {
    assert.ok(names({}).includes('Regr') && !names({}).includes('OnDemand'), 'full run: the regression API is in, the on-demand one is not');
    assert.ok(!names({ group: 'regression' }).includes('OnDemand'));
    for (const o of [{ group: 'smoke' }, { tags: ['smoke'] }, { apis: ['OnDemand'] }]) {
      const n = names(o);
      assert.ok(n.includes('OnDemand'), `${JSON.stringify(o)} runs it`);
      assert.ok(n.includes('Auth') && !n.includes('Regr'), 'the token pre-test comes along, the regression API does not');
    }
    assert.deepEqual(planRun({ group: 'smoke' }).groups, ['smoke']);
  });

  test('a smoke run is positive only: the login runs its one token test, not the wrong-secret case (unless --deps full is asked for)', () => {
    const authTests = (o) => planRun(o).plan.find((a) => a.name === 'Auth').total;
    assert.equal(authTests({ group: 'smoke' }), 1, 'the on-demand group: only the setup step of the login');
    assert.equal(authTests({ apis: ['OnDemand'] }), 1);
    assert.equal(planRun({ group: 'smoke' }).dependencies, 'setup');
    assert.equal(authTests({ group: 'smoke', dependencies: 'full' }), 2, 'an explicit --deps full still runs the whole login API');
    assert.equal(authTests({ group: 'regression' }), 2, 'a regression run is unchanged: the prerequisite runs all its tests');
    assert.equal(planRun({ group: 'regression' }).dependencies, 'full');
  });

  test('the group is marked standalone for the viewer and for --parallel, and an ordinary group is not', async () => {
    const { configuredGroups, standaloneTags } = await import('../src/groups.js');
    const cfg = JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
    assert.deepEqual(configuredGroups(cfg).map((g) => [g.tag, g.standalone === true]), [['regression', false], ['smoke', true]]);
    assert.deepEqual(standaloneTags(cfg), ['smoke']);
    const { getCatalog } = await import('../src/viewer-api.js');
    assert.deepEqual(getCatalog().groups.map((g) => [g.tag, Boolean(g.standalone)]), [['regression', false], ['smoke', true]]);
  });

  test('validate accepts the group and an API carrying only its tag', () => {
    const cfg = JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
    const entries = [{ file: 'x.json', errors: [], def: { name: 'X', tags: ['smoke'], tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 } }] } }];
    assert.deepEqual(lintSuite(entries, { config: cfg, env: {} }).filter((i) => /group/i.test(i.message)), []);
  });
});

describe('settings.delayBetweenTestsMs: a pause after every test, and the estimate counts it', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE;
  const apiFile = () => path.join(process.env.API_APIS_DIR, 'pause.json');
  let savedConfig;
  const setDelay = (ms) => { const cfg = JSON.parse(savedConfig); cfg.settings.delayBetweenTestsMs = ms; fs.writeFileSync(cfgFile(), JSON.stringify(cfg)); };
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    fs.writeFileSync(apiFile(), JSON.stringify({ name: 'PauseApi', order: 8, dependsOn: ['Auth'], auth: 'none', tests: ['a', 'b', 'c', 'd'].map((n) => ({ name: `Test ${n}`, method: 'GET', path: '/missing', expect: { status: 404 } })) }));
  });
  after(() => { fs.writeFileSync(cfgFile(), savedConfig); fs.rmSync(apiFile(), { force: true }); });
  const timed = async () => { const t0 = Date.now(); const r = await runSuite({ apis: ['PauseApi'], scenario: 'all', dependencies: 'setup', live: false }); return { ms: Date.now() - t0, total: r.summary.total }; };

  test('the engine waits after every test (5 tests x 250 ms)', async () => {
    setDelay(0); const fast = await timed();
    setDelay(250); const slow = await timed();
    assert.equal(fast.total, 5); assert.equal(slow.total, 5);
    assert.ok(slow.ms - fast.ms >= 900, `with the pause the run took ${slow.ms - fast.ms} ms longer (expected about 1250)`);
  });

  test('the estimate of the viewer adds the pause to every test', async () => {
    const { previewPlan } = await import('../src/viewer-api.js');
    setDelay(0); const a = previewPlan({ apis: ['PauseApi'], scenario: 'all' });
    setDelay(1000); const b = previewPlan({ apis: ['PauseApi'], scenario: 'all' });
    assert.equal(b.estimateMs - a.estimateMs, a.total * 1000);
  });
});

describe('the poll limit of the suite: every 2000 ms, at most 100 polls, then the test fails', () => {
  const file = () => path.join(process.env.API_APIS_DIR, 'polllimit.json');
  before(() => {
    fs.writeFileSync(file(), JSON.stringify({ name: 'PollLimit', order: 77, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      // no maxAttempts: the default decides (intervalMs is shortened only so that the test itself is quick)
      { name: 'Never finishes', method: 'GET', path: '/op-never', retries: 0, poll: { until: { '$.status': 'Done' }, intervalMs: 1 }, expect: { status: 200 } },
      { name: 'Explicit limit wins', method: 'GET', path: '/op-never', retries: 0, poll: { until: { '$.status': 'Done' }, intervalMs: 1, maxAttempts: 7 }, expect: { status: 200 } },
    ] }));
  });
  after(() => fs.rmSync(file(), { force: true }));
  test('the default is 100 polls and 2000 ms; the test FAILS when the condition is never met; an explicit maxAttempts still wins', async () => {
    const { PollDefaults } = await import('../src/execute.js');
    assert.deepEqual(PollDefaults, { intervalMs: 2000, maxAttempts: 100 });
    const result = await runSuite({ apis: ['PollLimit'], scenario: 'all', live: false });
    const [never, explicit] = result.apis.find((a) => a.name === 'PollLimit').tests;
    const poll = (t) => t.assertions.find((a) => a.polls);
    assert.equal(never.status, 'failed', 'a poll that never reaches its condition FAILS');
    assert.equal(poll(never).polls, 100);
    assert.match(poll(never).desc, /max 100\)/);
    assert.match(poll(never).message, /not reached after 100 request\(s\)/);
    assert.equal(explicit.status, 'failed');
    assert.equal(poll(explicit).polls, 7);
  });
});

describe('a long poll is visible and keeps its rhythm', () => {
  const file = () => path.join(process.env.API_APIS_DIR, 'pollrhythm.json');
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  before(() => {
    fs.writeFileSync(file(), JSON.stringify({ name: 'PollRhythm', order: 79, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      // every answer takes ~60 ms; the poll asks every 150 ms: 10 polls = 9 waits of ~90 ms (not 9 x 150 ms)
      { name: 'Waits for something that never comes', method: 'GET', path: '/slow?ms=60', retries: 0, poll: { until: { '$.never': true }, intervalMs: 150, maxAttempts: 10 }, expect: { status: 200 } },
    ] }));
  });
  after(() => fs.rmSync(file(), { force: true }));

  test('the poll asks every intervalMs: the time the request took is part of the interval, not added to it', async () => {
    const t0 = Date.now();
    const result = await runSuite({ apis: ['PollRhythm'], scenario: 'all', live: false });
    const took = Date.now() - t0, poll = result.apis.find((a) => a.name === 'PollRhythm').tests[0].assertions.find((a) => a.polls);
    assert.equal(poll.polls, 10);
    // the old rhythm (wait the whole interval after every answer) needs 10 x 60 + 9 x 150 = 1950 ms; the interval itself gives 9 x 150 = 1350 ms (+ the pre-test)
    assert.ok(took < 1800, `10 polls of 150 ms took ${took} ms: the wait must be what is left of the interval`);
  });

  test('live.json says "poll N / max" while a test polls (the viewer shows it, so a long poll does not look like a hung run)', async () => {
    const { LiveRun } = await import('../src/live.js');
    const was = LiveRun.pollWriteMs;
    LiveRun.pollWriteMs = 0;                         // write at every poll: the test must not wait for the usual 3 s
    const dir = path.join(process.env.API_REPORTS_DIR, '2026-02-10T00-00-00-000Z');
    try {
      const run = runSuite({ apis: ['PollRhythm'], scenario: 'all', live: { dir } });
      let seen = null;
      for (let i = 0; i < 100 && !seen; i++) {
        await sleepMs(50);
        try { const l = JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8')); if (l.current?.poll?.done >= 3) seen = l.current; } catch { /* mid-write */ }
      }
      await run;
      assert.ok(seen, 'live.json never carried a poll counter');
      assert.equal(seen.test, 'Waits for something that never comes');
      assert.equal(seen.poll.max, 10);
      assert.ok(seen.poll.done >= 3 && seen.poll.done <= 10);
      const after = JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8'));
      assert.equal(after.current, null, 'no poll counter is left behind when the test is done');
    } finally { LiveRun.pollWriteMs = was; fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a response-time limit (maxTimeMs) is a warning, never a failure', () => {
  const file = () => path.join(process.env.API_APIS_DIR, 'timelimit.json');
  before(() => {
    fs.writeFileSync(file(), JSON.stringify({ name: 'TimeLimit', order: 80, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'Slower than its limit', method: 'GET', path: '/slow?ms=120', retries: 0, expect: { status: 200, maxTimeMs: 20 } },
      { name: 'Within its limit', method: 'GET', path: '/slow?ms=1', retries: 0, expect: { status: 200, maxTimeMs: 5000 } },
      { name: 'Slow and also wrong', method: 'GET', path: '/slow?ms=120', retries: 0, expect: { status: 404, maxTimeMs: 20 } },
    ] }));
  });
  after(() => fs.rmSync(file(), { force: true }));

  test('over the limit: the test PASSES with a warning; a real failure next to it still fails', async () => {
    const result = await runSuite({ apis: ['TimeLimit'], scenario: 'all', live: false });
    const [slow, fast, both] = result.apis.find((a) => a.name === 'TimeLimit').tests;
    assert.equal(slow.status, 'passed', JSON.stringify(slow.assertions));
    assert.equal(slow.overLimit.limitMs, 20);
    assert.ok(slow.overLimit.ms >= 100);
    const check = slow.assertions.find((a) => /response time/.test(a.desc));
    assert.equal(check.pass, true);
    assert.ok(check.warn && /over the limit \(a warning, not a failure\)/.test(check.message));
    assert.equal(fast.status, 'passed'); assert.equal(fast.overLimit, undefined, 'a test within its limit carries no warning');
    assert.equal(both.status, 'failed', 'the wrong status still fails the test');
    assert.ok(both.overLimit, 'and the slowness is still reported');
    assert.equal(result.summary.failed, 1);
    assert.equal(result.summary.slower, 2, 'both slow tests are counted as warnings');
    assert.equal(isGreen({ ...result, apis: result.apis.map((a) => ({ ...a, tests: a.tests.filter((t) => t.name !== 'Slow and also wrong') })), summary: { ...result.summary, failed: 0, errors: 0 } }), true);
  });

  test('the checks of an exceeded limit are the only ones that carry warn; evaluating maxTimeMs directly', () => {
    const { checkExpectations: check } = { checkExpectations };
    const over = check({ maxTimeMs: 100 }, { status: 200, headers: {}, text: '', durationMs: 101 })[0];
    assert.deepEqual({ pass: over.pass, warn: over.warn }, { pass: true, warn: { ms: 101, limitMs: 100 } });
    const ok = check({ maxTimeMs: 100 }, { status: 200, headers: {}, text: '', durationMs: 100 })[0];
    assert.deepEqual({ pass: ok.pass, warn: ok.warn }, { pass: true, warn: undefined });
  });
});

// ============================================================ performance warnings ============================================================
describe('performance warnings: a test that passes but is clearly slower than the last time it passed (a warning, never a failure)', () => {
  const cfgFile = () => process.env.API_CONFIG_FILE;
  let savedConfig;
  const setPerf = (performance) => { const c = JSON.parse(savedConfig); c.settings = { ...c.settings, ...(performance ? { performance } : {}) }; fs.writeFileSync(cfgFile(), JSON.stringify(c)); };
  before(() => {
    savedConfig = fs.readFileSync(cfgFile(), 'utf8');
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'perf.json'), JSON.stringify({ name: 'Perf', order: 77, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: [
      { name: 'Slow call', method: 'GET', path: '/slow?ms={{env.PERF_MS}}', expect: { status: 200 } },
      { name: 'Fast call that fails', method: 'GET', path: '/missing', expect: { status: 200 } },
    ] }));
  });
  after(() => { fs.writeFileSync(cfgFile(), savedConfig); fs.rmSync(path.join(process.env.API_APIS_DIR, 'perf.json'), { force: true }); delete process.env.PERF_MS; });

  test('slowerThanBefore needs the percentage AND the minimum difference; nothing to compare with, disabled or faster = no warning', async () => {
    const { slowerThanBefore } = await import('../src/baseline.js');
    const cfg = { enabled: true, slowerPercent: 50, minDeltaMs: 2000 };
    assert.equal(slowerThanBefore({ ms: 1000, runId: 'r1' }, 2500, cfg), null, '+150% but only 1.5 s more: noise');
    assert.equal(slowerThanBefore({ ms: 10000, runId: 'r1' }, 11900, cfg), null, '+1.9 s but only +19%');
    assert.deepEqual(slowerThanBefore({ ms: 4000, runId: 'r1' }, 6500, cfg), { previousMs: 4000, ms: 6500, deltaMs: 2500, percent: 63, previousRunId: 'r1' });
    assert.equal(slowerThanBefore(undefined, 99999, cfg), null, 'no earlier result');
    assert.equal(slowerThanBefore({ ms: 4000 }, 9000, { ...cfg, enabled: false }), null, 'switched off');
    assert.equal(slowerThanBefore({ ms: 9000 }, 4000, cfg), null, 'faster');
  });

  test('the same test, fast and then slow: the second run warns (status stays passed, the run stays green), the next run compares with that one', async () => {
    setPerf({ slowerPercent: 50, minDeltaMs: 400 });
    process.env.PERF_MS = '50';
    const first = await runSuite({ apis: ['Perf'], scenario: 'all', live: false });
    const t1 = (r) => r.apis.find((a) => a.name === 'Perf').tests;
    assert.equal(t1(first)[0].perf, undefined, 'nothing to compare with the first time');
    process.env.PERF_MS = '1500';
    const second = await runSuite({ apis: ['Perf'], scenario: 'all', live: false });
    const slow = t1(second)[0];
    assert.equal(slow.status, 'passed');
    assert.ok(slow.perf && slow.perf.ms >= 1400 && slow.perf.previousMs < 400 && slow.perf.percent > 100, JSON.stringify(slow.perf));
    assert.equal(second.summary.slower, 1);
    assert.equal(t1(second)[1].perf, undefined, 'a failing test is never a performance warning');
    assert.equal(second.summary.failed, 1, 'only the real failure fails the run');
    const third = await runSuite({ apis: ['Perf'], scenario: 'all', live: false });
    assert.equal(t1(third)[0].perf, undefined, 'the baseline is now the 1.5 s of the second run');
    assert.equal(third.summary.slower, 0);
    const file = JSON.parse(fs.readFileSync(path.join(process.env.API_REPORTS_DIR, 'baseline.json'), 'utf8'));
    assert.ok(file.test['Perf::Slow call'].ms >= 1400, 'the baseline of the environment is kept in reports/baseline.json');
  });

  test('a run without comparison (baseline: false) or with performance.enabled false gives no warning and does not touch the baseline', async () => {
    process.env.PERF_MS = '50';
    setPerf({ slowerPercent: 50, minDeltaMs: 400 });
    await runSuite({ apis: ['Perf'], scenario: 'all', live: false });      // baseline: 50 ms
    process.env.PERF_MS = '1500';
    const off = await runSuite({ apis: ['Perf'], scenario: 'all', live: false, baseline: false });
    assert.equal(off.apis.find((a) => a.name === 'Perf').tests[0].perf, undefined);
    setPerf({ enabled: false });
    const disabled = await runSuite({ apis: ['Perf'], scenario: 'all', live: false });
    assert.equal(disabled.summary.slower, 0);
    const file = JSON.parse(fs.readFileSync(path.join(process.env.API_REPORTS_DIR, 'baseline.json'), 'utf8'));
    assert.ok(file.test['Perf::Slow call'].ms < 400, 'still the fast run: neither of the two runs above saved anything');
  });
});

// ============================================================ MCP server ============================================================
describe('MCP server', () => {
  test('lists tools and serves list_apis / validate_apis / run_api / get_test_result / api_issues', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const client = new Client({ name: 'selftest', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src', 'mcp-server.js')], cwd: ROOT, env: { ...process.env } }));
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      for (const n of ['list_apis', 'get_api', 'validate_apis', 'add_api', 'add_test', 'remove_test', 'run_api', 'run_suite', 'list_runs', 'run_status', 'get_run', 'get_test_result', 'get_last_report', 'api_issues']) assert.ok(names.includes(n), `missing tool ${n}`);
      const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return { isError: r.isError, data: (() => { try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; } })() }; };

      assert.deepEqual((await call('list_apis')).data.apis.map((a) => a.name), ['Auth', 'Items', 'Second']);
      assert.equal((await call('validate_apis')).data.ok, true);

      const added = await call('add_test', { api: 'Second', test: { name: 'Added by MCP', method: 'GET', path: '/items', expect: { status: 200 } } });
      assert.equal(added.isError, false);
      assert.equal((await call('remove_test', { api: 'Second', test: 'Added by MCP' })).isError, false);
      assert.equal((await call('add_test', { api: 'Second', test: { name: 'bad', method: 'GET', expect: {} } })).isError, true);

      state.issued = 0; state.items = [];
      const run = (await call('run_api', { apis: ['Second'] })).data;
      // "Second" pulls in "Items", which contains two deliberately failing tests: the run is red and both are listed
      assert.equal(run.green, false);
      assert.deepEqual(run.regressions.map((r) => r.test), ['API defect with a documented root cause', 'Real regression']);
      assert.ok(run.report);

      const one = (await call('get_test_result', { api: 'Items', test: 'Create item' })).data;
      assert.equal(one.status, 'passed');
      assert.equal(one.response.status, 201);
      assert.equal((await call('get_test_result', { api: 'Items', test: 'item' })).isError, true); // ambiguous
      assert.equal((await call('get_run')).data.green, false);
      assert.equal((await call('api_issues')).data.length, 1);
      assert.ok(Array.isArray((await call('list_runs')).data));
      const exported = (await call('export_run', { format: 'all', out: path.join(tmp, 'mcp-exports') })).data;
      assert.deepEqual(exported.map((f) => f.format), ['html', 'csv']);
      assert.ok(exported.every((f) => fs.existsSync(f.file)));
      assert.equal((await call('export_run', { run: 'no-such-run' })).isError, true);
      const named = (await call('run_api', { apis: ['Second'], scenario: 'positive', dependencies: 'setup', name: 'MCP named run' })).data;
      assert.deepEqual({ name: named.name, status: named.status, green: named.green }, { name: 'MCP named run', status: 'finished', green: true });
      assert.equal((await call('control_run', { command: 'pause' })).isError, true, 'nothing is executing, so there is nothing to pause');

      // background run: returns at once with the run id; run_status follows it until it is finished
      state.issued = 0;
      const bg = (await call('run_api', { apis: ['Auth'], background: true })).data;
      assert.equal(bg.started, true);
      assert.equal(bg.plannedTests, 2);
      let status;
      for (let i = 0; i < 100; i++) {
        status = (await call('run_status')).data;
        if (status.status === 'finished') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(status.status, 'finished');
      assert.equal(status.run, bg.runId);
      assert.deepEqual(status.progress, { done: 2, total: 2 });
    } finally { await client.close(); }
  });
});

// ============================================================ API versions: a run can be limited to some of them ============================================================
describe('API versions', () => {
  const bearer = { type: 'bearer', token: '{{vars.accessToken}}' };
  let planRun, defaultRunName, versionsLib;
  const mark = (o, api = 'Vers') => { const p = planRun({ apis: [api], dependencies: 'setup', ...o }); return Object.fromEntries(p.testsFor(p.selected.find((e) => e.def.name === api)).map((i) => [i.test.name, i.setup ? 'setup' : 'run'])); };
  const marked = (o, how) => Object.keys(mark(o)).filter((n) => mark(o)[n] === how);

  before(async () => {
    ({ planRun, defaultRunName } = await import('../src/runner.js'));
    versionsLib = await import('../src/versions.js');
    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'vers.json'), JSON.stringify({ name: 'Vers', order: 70, dependsOn: ['Auth'], auth: bearer, tests: [
      { name: 'Create via v3', method: 'POST', path: '/v3/items', body: { name: 'versioned' }, expect: { status: 201 }, extract: { vid: '$.id' } },
      { name: 'List via v2 (verification)', method: 'GET', path: '/v2/items', expect: { status: 200 } },
      { name: 'List via v2 (stores the item)', method: 'GET', path: '/v2/items', expect: { status: 200 }, extract: { vobj: { path: "$[?(@.id=='{{vars.vid}}')]", pick: 0 } } },
      { name: 'Update via v1', method: 'PUT', path: '/v1/items', body: [{ $merge: ['{{vars.vobj}}', { name: 'by v1' }] }], expect: { status: 200 } },
      { name: 'Unknown route via v1 is rejected', method: 'GET', path: '/v1/no-such-route', expect: { status: 404 } },
      { name: 'Get via v3', method: 'GET', path: '/v3/items', expect: { status: 200 } },
      { name: 'Explicit version on a route without one', method: 'GET', path: '/items', version: 'v2', expect: { status: 200 } },
      { name: 'Call without any version', method: 'GET', path: '/whoami', expect: { status: 200 } },
    ] }));
  });
  after(() => fs.rmSync(path.join(process.env.API_APIS_DIR, 'vers.json'), { force: true }));

  test('the version of a test: its version field, else the /v<N>/ segment of the path, else none', () => {
    const { versionOf, cleanVersions, normalizeVersion } = versionsLib;
    assert.equal(versionOf({ path: '/statutory-reporting/v3/reporting-entities/{{vars.entityId}}/journals' }), 'v3');
    assert.equal(versionOf({ path: '/statutory-reporting/v2/x?next=/v1/y' }), 'v2', 'only the path counts, not the query');
    assert.equal(versionOf({ path: '/v10/x' }), 'v10');
    assert.equal(versionOf({ path: '/items', version: 'V2' }), 'v2', 'the explicit field wins, in any case');
    assert.equal(versionOf({ path: '/v1/items', version: 3 }), 'v3');
    assert.equal(versionOf({ url: 'https://h/api/v4/z' }), 'v4');
    assert.equal(versionOf({ path: '/oauth2/token' }), null);
    assert.equal(versionOf({ path: '/value/x' }), null, '"/value/" is not a version');
    assert.equal(normalizeVersion('3'), 'v3');
    assert.deepEqual(cleanVersions('v2, V1,v2'), ['v1', 'v2'], 'normalised, no repeats, lowest first');
    assert.deepEqual(cleanVersions(['v10', 'v2']), ['v2', 'v10'], 'v2 sorts before v10');
    assert.equal(cleanVersions(undefined), null);
    assert.equal(cleanVersions(''), null);
    assert.throws(() => cleanVersions('x1'), /Unknown version "x1"/);
  });

  test('no version choice (or every version) runs everything, exactly as before', () => {
    const everything = mark({});
    assert.ok(Object.values(everything).every((v) => v === 'run') && Object.keys(everything).length === 8);
    assert.deepEqual(mark({ versions: ['v1', 'v2', 'v3'] }), everything, 'every version that exists chosen = no limit');
    assert.equal(planRun({ apis: ['Vers'], versions: ['v1', 'v2', 'v3'], dependencies: 'setup' }).versions.chosen, null);
    assert.deepEqual(planRun({ apis: ['Vers'], versions: ['v1'], dependencies: 'setup' }).versions.chosen, ['v1']);
  });

  test('the plan lists the versions that exist with their test counts (per scenario), whatever is chosen', () => {
    const avail = (o) => planRun({ apis: ['Vers'], dependencies: 'setup', ...o }).versions.available.map((v) => `${v.version}:${v.tests}`);
    assert.deepEqual(avail({}), ['v1:2', 'v2:3', 'v3:2']);
    assert.deepEqual(avail({ versions: ['v3'] }), ['v1:2', 'v2:3', 'v3:2'], 'choosing a version does not hide the others');
    assert.deepEqual(avail({ scenario: 'positive' }), ['v1:1', 'v2:3', 'v3:2'], 'counts follow the scenario');
    assert.deepEqual(avail({ scenario: 'negative' }), ['v1:1']);
  });

  test('only the chosen versions run; tests of other versions that store values or change data still run as setup steps', () => {
    assert.deepEqual(mark({ versions: ['v1'] }), {
      'Create via v3': 'setup', 'List via v2 (stores the item)': 'setup',          // the chosen update needs the item and its object
      'Update via v1': 'run', 'Unknown route via v1 is rejected': 'run', 'Call without any version': 'run',
    }, 'pure verification reads of other versions are left out');
    assert.deepEqual(mark({ versions: ['v3'] }), {
      'Create via v3': 'run', 'List via v2 (stores the item)': 'setup', 'Update via v1': 'setup', 'Get via v3': 'run', 'Call without any version': 'run',
    });
    assert.deepEqual(Object.keys(mark({ versions: ['v2'] })), ['Create via v3', 'List via v2 (verification)', 'List via v2 (stores the item)', 'Update via v1', 'Explicit version on a route without one', 'Call without any version']);
    assert.equal(mark({ versions: ['v2'] })['Explicit version on a route without one'], 'run', 'the version field counts like a version in the path');
    assert.equal(mark({ versions: ['v2'] })['Update via v1'], 'setup');
    assert.deepEqual(marked({ versions: ['v1', 'v3'] }, 'run'), ['Create via v3', 'Update via v1', 'Unknown route via v1 is rejected', 'Get via v3', 'Call without any version']);
  });

  test('versions combine with the scenario: a negative run of v1 still prepares its data', () => {
    assert.deepEqual(mark({ versions: ['v1'], scenario: 'negative' }), {
      'Create via v3': 'setup', 'List via v2 (stores the item)': 'setup', 'Update via v1': 'setup', 'Unknown route via v1 is rejected': 'run',
    });
    // positive run of v3: the v1 update is a setup step now, the negative test is out of the scenario altogether
    const pos = mark({ versions: ['v3'], scenario: 'positive' });
    assert.equal(pos['Update via v1'], 'setup');
    assert.equal('Unknown route via v1 is rejected' in pos, false);
  });

  test('the token pre-test is never narrowed by a version, the setup totals are reported, and an unknown version fails clearly', () => {
    const p = planRun({ apis: ['Vers'], versions: ['v1'], dependencies: 'setup' });
    assert.equal(p.plan.find((a) => a.name === 'Auth').total, 1, 'the token step always runs');
    assert.equal(p.plan.find((a) => a.name === 'Vers').setup, 2);
    assert.equal(p.setupTotal, p.plan.reduce((n, a) => n + a.setup, 0));
    assert.throws(() => planRun({ apis: ['Vers'], versions: ['v9'] }), /Nothing to run: no test of this selection uses v9 \(available: v1, v2, v3\)/);
    assert.throws(() => planRun({ apis: ['Vers'], versions: ['newest'] }), /Unknown version "newest"/);
    assert.doesNotThrow(() => planRun({ apis: ['Vers'], versions: ['v1', 'v9'] }), 'one version that exists is enough');
    // an API without any versioned test (the stub Items API): the choice changes nothing for it
    assert.equal(planRun({ apis: ['Items'], versions: ['v1'] }).versions.available.length, 0);
  });

  test('a limited run says so in its name; a run of every version does not', () => {
    const limited = planRun({ apis: ['Vers'], versions: ['v1', 'v2'], dependencies: 'setup' });
    assert.match(defaultRunName(limited, { apis: ['Vers'] }), /^Vers · All scenarios · V1 \+ V2 · test · /);
    const all = planRun({ apis: ['Vers'], dependencies: 'setup' });
    assert.doesNotMatch(defaultRunName(all, { apis: ['Vers'] }), /V1|V2|V3/);
  });

  test('validate: the version field of a test must look like a version', () => {
    const lint = (version) => validateApi({ name: 'V', tests: [{ name: 't', method: 'GET', path: '/x', expect: { status: 200 }, version }] });
    assert.deepEqual(lint('v2'), []);
    assert.deepEqual(lint(3), []);
    assert.match(lint('beta').join(), /version must look like "v1"/);
  });

  test('a real run: the chosen version is recorded, the other versions\' reads are skipped, the setup steps run', async () => {
    const result = await runSuite({ apis: ['Vers'], versions: ['v1'], dependencies: 'setup', live: false });
    assert.deepEqual(result.meta.filters.versions, ['v1']);
    assert.match(result.meta.name, / · V1 · test · /);
    const vers = result.apis.find((a) => a.name === 'Vers').tests;
    assert.deepEqual(vers.map((t) => [t.name, t.status, Boolean(t.setup)]), [
      ['Create via v3', 'passed', true], ['List via v2 (stores the item)', 'passed', true], ['Update via v1', 'passed', false],
      ['Unknown route via v1 is rejected', 'passed', false], ['Call without any version', 'passed', false],
    ]);
    const full = await runSuite({ apis: ['Vers'], dependencies: 'setup', live: false });
    assert.equal(full.meta.filters.versions, undefined, 'no limit, nothing recorded');
    assert.equal(full.apis.find((a) => a.name === 'Vers').tests.length, 8);
  });

  test('the command line: --versions limits the run (also "v1,v2" and a repeated flag)', async () => {
    const { spawn } = await import('node:child_process');
    // asynchronous on purpose: the stub API lives in this process, a blocking spawnSync would stop it from answering
    const run = (...args) => new Promise((resolveRun) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'run', '--api', 'Vers', '--deps', 'setup', '--no-report', ...args], { env: process.env });
      let stdout = '', stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('close', (status) => resolveRun({ status, stdout, stderr }));
    });
    const out = await run('--versions', 'v3');
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /Create via v3 .*\n.*Get via v3/s);
    assert.doesNotMatch(out.stdout, /Unknown route via v1/);
    assert.match(out.stdout, / · V3 · test · /, 'the name says which version');
    assert.match((await run('--versions', 'v1,v3')).stdout, / · V1 \+ V3 · test · /);
    assert.match((await run('--versions', 'v1', '--versions', 'v3')).stdout, / · V1 \+ V3 · test · /);
    const bad = await run('--versions', 'v9');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout + bad.stderr, /no test of this selection uses v9/);
  });

  test('latest: the call a test makes ignores its version, and the newest version of a call is worked out over the whole suite', () => {
    const { operationKey, latestIndex, isLatestVersion, versionRole, parseVersionChoice, versionsLabel } = versionsLib;
    assert.equal(operationKey({ method: 'post', path: '/statutory-reporting/v3/reporting-entities/{{vars.entityId}}/journals?x=1' }), 'POST /statutory-reporting/vN/reporting-entities/{x}/journals');
    assert.equal(operationKey({ method: 'GET', path: '/v2/items/' }), 'GET /vN/items', 'a trailing slash does not make another call');
    assert.equal(operationKey({ method: 'GET', path: '/a/{{$badGuid}}/b' }), operationKey({ method: 'GET', path: '/a/{{vars.id}}/b' }), 'every id placeholder is the same call');
    assert.notEqual(operationKey({ method: 'PUT', path: '/v1/items' }), operationKey({ method: 'GET', path: '/v1/items' }), 'the method is part of the call');
    const tests = [{ method: 'PUT', path: '/v3/j/{{vars.id}}' }, { method: 'PUT', path: '/v2/j/{{vars.id}}' }, { method: 'GET', path: '/v2/j' }, { method: 'GET', path: '/plain' }];
    const idx = latestIndex(tests);
    assert.deepEqual(tests.map((t) => versionRole(t, idx)), ['latest', 'lower', 'only', null],
      'v2 of the update is older than v3; a call with ONE version is neither newer nor older (its only version); a call without a version has no role');
    assert.deepEqual(tests.map((t) => isLatestVersion(t, idx)), [true, false, true, true], '"latest" in the loose sense: anything that is not an older version');
    // V1 is the first version, not a later one: alone it is the only version, next to a V2 it is the lower one
    const v1Alone = latestIndex([{ method: 'GET', path: '/v1/x' }]);
    assert.equal(versionRole({ method: 'GET', path: '/v1/x' }, v1Alone), 'only');
    const v1AndV2 = latestIndex([{ method: 'GET', path: '/v1/x' }, { method: 'GET', path: '/v2/x' }]);
    assert.deepEqual([{ method: 'GET', path: '/v1/x' }, { method: 'GET', path: '/v2/x' }].map((t) => versionRole(t, v1AndV2)), ['lower', 'latest']);
    assert.equal(versionRole({ method: 'GET', path: '/v1/x', derivedFrom: 'src' }, v1Alone), 'lower', 'a generated lower-version copy is always lower');
    assert.equal(parseVersionChoice('latest'), 'latest');
    assert.equal(parseVersionChoice([' LATEST ']), 'latest');
    assert.deepEqual(parseVersionChoice('v2,v1'), ['v1', 'v2']);
    assert.equal(parseVersionChoice(''), null);
    assert.throws(() => parseVersionChoice('latest,v1'), /"latest" cannot be combined with specific versions/);
    assert.equal(versionsLabel('latest'), 'Latest versions');
    assert.equal(versionsLabel(['v1', 'v2']), 'V1 + V2');
  });

  test('latest: only the newest version of every call runs; older versions that store values or change data still run as setup steps', () => {
    // GET /vN/items exists in v2 (twice) and v3: v3 is the latest, the two v2 reads are older. Everything else has one version or none.
    assert.deepEqual(mark({ versions: 'latest' }), {
      'Create via v3': 'run', 'List via v2 (stores the item)': 'setup', 'Update via v1': 'run', 'Unknown route via v1 is rejected': 'run',
      'Get via v3': 'run', 'Explicit version on a route without one': 'run', 'Call without any version': 'run',
    }, 'the verification read of the older version is left out, the one that stores the item stays as a setup step');
    assert.deepEqual(mark({ versions: ['latest'] }), mark({ versions: 'latest' }), 'a list with latest is the same');
    const p = planRun({ apis: ['Vers'], versions: 'latest', dependencies: 'setup' });
    assert.deepEqual([p.versions.latest, p.versions.lowerTests, p.versions.chosen], [true, 2, null]);
    assert.equal(p.plan.find((a) => a.name === 'Vers').setup, 1);
    // nothing older in the selection (the stub Items API has no version at all, a negative run of Vers has no older negative test): latest limits nothing
    assert.deepEqual([planRun({ apis: ['Items'], versions: 'latest' }).versions.latest, planRun({ apis: ['Items'], versions: 'latest' }).versions.lowerTests], [false, 0]);
    assert.equal(planRun({ apis: ['Vers'], versions: 'latest', scenario: 'negative', dependencies: 'setup' }).versions.latest, false);
    assert.equal(planRun({ apis: ['Vers'], versions: 'latest', scenario: 'positive', dependencies: 'setup' }).versions.lowerTests, 2);
    assert.throws(() => planRun({ apis: ['Vers'], versions: ['latest', 'v1'] }), /cannot be combined/);
    // the token pre-test is not narrowed
    assert.equal(p.plan.find((a) => a.name === 'Auth').total, 1);
  });

  test('latest: the run name and the saved filters say so; a run that limits nothing says nothing', async () => {
    const limited = planRun({ apis: ['Vers'], versions: 'latest', dependencies: 'setup' });
    assert.match(defaultRunName(limited, { apis: ['Vers'] }), /^Vers · All scenarios · Latest versions · test · /);
    assert.doesNotMatch(defaultRunName(planRun({ apis: ['Items'], versions: 'latest' }), { apis: ['Items'] }), /Latest/);
    const result = await runSuite({ apis: ['Vers'], versions: 'latest', dependencies: 'setup', live: false });
    assert.equal(result.meta.filters.versions, 'latest');
    assert.deepEqual(result.apis.find((a) => a.name === 'Vers').tests.map((t) => [t.name, t.status, Boolean(t.setup)]), [
      ['Create via v3', 'passed', false], ['List via v2 (stores the item)', 'passed', true], ['Update via v1', 'passed', false],
      ['Unknown route via v1 is rejected', 'passed', false], ['Get via v3', 'passed', false], ['Explicit version on a route without one', 'passed', false], ['Call without any version', 'passed', false],
    ]);
    const none = await runSuite({ apis: ['Items'], versions: 'latest', scenario: 'positive', dependencies: 'setup', live: false });
    assert.equal(none.meta.filters.versions, undefined, 'no older version in the selection: no limit is recorded');
  });

  test('latest: the command line (--versions latest) and the viewer preview', async () => {
    const { spawn } = await import('node:child_process');
    const run = (...args) => new Promise((resolveRun) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'run', '--api', 'Vers', '--deps', 'setup', '--no-report', ...args], { env: process.env });
      let stdout = '', stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('close', (status) => resolveRun({ status, stdout, stderr }));
    });
    const out = await run('--versions', 'latest');
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, / · Latest versions · test · /);
    assert.match(out.stdout, /Get via v3/);
    assert.doesNotMatch(out.stdout, /List via v2 \(verification\)/, 'the older version\'s plain read is left out');
    const mixed = await run('--versions', 'latest,v1');
    assert.notEqual(mixed.status, 0);
    assert.match(mixed.stdout + mixed.stderr, /cannot be combined/);

    const { previewPlan } = await import('../src/viewer-api.js');
    const some = previewPlan({ apis: ['Vers'], versions: ['latest'] });
    assert.deepEqual([some.versions.latest, some.versions.lowerTests, some.versions.chosen], [true, 2, null]);
    assert.match(some.name, / · Latest versions · /);
    assert.ok(some.total < previewPlan({ apis: ['Vers'] }).total, 'fewer tests than every version');
    assert.throws(() => previewPlan({ apis: ['Vers'], versions: ['latest', 'v1'] }), (e) => e.status === 400 && /cannot be combined/.test(e.message));
  });

  test('marks: the plan counts the latest and the lower tests, every result says which version it called, and the APIs list flags the lower ones', async () => {
    // 7 of the 8 Vers tests have a version; /vN/items GET exists in v2 (twice) and v3: the v3 read is the latest, the two v2 reads are lower. The other four calls
    // (create v3, update v1, unknown route v1, the explicit v2 read) exist in ONE version only: neither latest nor lower, the only version of their call
    const p = planRun({ apis: ['Vers'], dependencies: 'setup' });
    const counts = (plan, name) => { const a = plan.find((x) => x.name === name); return [a.latestTests, a.lowerTests, a.onlyTests]; };
    assert.deepEqual(counts(p.plan, 'Vers'), [1, 2, 4]);
    assert.deepEqual(counts(p.plan, 'Auth'), [0, 0, 0], 'the token pre-test belongs to no version');
    // the numbers follow what is planned: a latest-only run leaves the plain older read out; the only-version calls are on both sides
    const only = planRun({ apis: ['Vers'], versions: 'latest', dependencies: 'setup' }).plan.find((a) => a.name === 'Vers');
    assert.deepEqual([only.latestTests, only.lowerTests, only.onlyTests], [1, 1, 4], 'the older read that stores the item stays as a setup step');

    const result = await runSuite({ apis: ['Vers'], dependencies: 'setup', live: false });
    const byName = Object.fromEntries(result.apis.find((a) => a.name === 'Vers').tests.map((t) => [t.name, t]));
    assert.deepEqual([byName['Create via v3'].version, byName['Create via v3'].lowerVersion, byName['Create via v3'].onlyVersion], ['v3', undefined, true], 'the only version of its call');
    assert.deepEqual([byName['Get via v3'].lowerVersion, byName['Get via v3'].onlyVersion], [undefined, undefined], 'the newest of several versions carries neither flag');
    assert.deepEqual([byName['List via v2 (stores the item)'].version, byName['List via v2 (stores the item)'].lowerVersion], ['v2', true]);
    assert.deepEqual([byName['Explicit version on a route without one'].version, byName['Explicit version on a route without one'].lowerVersion], ['v2', undefined], 'the version field counts');
    assert.equal(byName['Call without any version'].version, undefined);
    assert.equal(result.apis.find((a) => a.name === 'Auth').tests.some((t) => t.version), false, 'no mark on the token tests');
    assert.deepEqual(result.meta.plan.find((a) => a.name === 'Vers').lowerTests, 2, 'the saved plan carries the counts (the cards of the viewer show them)');

    const { getApiDetails } = await import('../src/viewer-api.js');
    const vers = getApiDetails().find((a) => a.name === 'Vers');
    assert.deepEqual(vers.tests.filter((t) => t.lower).map((t) => t.name), ['List via v2 (verification)', 'List via v2 (stores the item)']);
    assert.deepEqual(vers.tests.filter((t) => t.only).map((t) => t.name), ['Create via v3', 'Update via v1', 'Unknown route via v1 is rejected', 'Explicit version on a route without one']);
    assert.deepEqual([vers.counts.latest, vers.counts.lower, vers.counts.only], [1, 2, 4]);
    assert.equal(getApiDetails().find((a) => a.name === 'Auth').counts.lower, 0);
  });

  test('the viewer: the catalogue and the preview know the versions; a bad version is a 400', async () => {
    const { getCatalog, previewPlan } = await import('../src/viewer-api.js');
    const cat = getCatalog();
    assert.deepEqual(cat.apis.find((a) => a.name === 'Vers').versions, { v1: 2, v2: 3, v3: 2 });
    assert.deepEqual(cat.apis.find((a) => a.name === 'Auth').versions, {}, 'the token pre-test belongs to no version');
    assert.deepEqual(cat.versions, [{ version: 'v1', tests: 2 }, { version: 'v2', tests: 3 }, { version: 'v3', tests: 2 }]);
    const all = previewPlan({ apis: ['Vers'] });
    assert.deepEqual([all.versions.chosen, all.versions.available.length], [null, 3]);
    const some = previewPlan({ apis: ['Vers'], versions: ['v1'] });
    assert.deepEqual(some.versions.chosen, ['v1']);
    assert.ok(some.total < all.total, 'fewer tests');
    assert.equal(some.setupTotal - all.setupTotal, 2, 'and the two setup steps of the other versions are counted (the token step is one in both)');
    assert.match(some.name, / · V1 · /);
    assert.throws(() => previewPlan({ apis: ['Vers'], versions: ['x'] }), (e) => e.status === 400 && /Unknown version/.test(e.message));
    assert.throws(() => previewPlan({ apis: ['Vers'], versions: ['v9'] }), (e) => e.status === 400 && /Nothing to run/.test(e.message));
  });
});

// ============================================================ lower-version tests: copies of the safe tests at every version below the latest ============================================================
describe('lower-version copies (src/derive.js)', () => {
  let lib;
  const get = (name, extra = {}) => ({ name, method: 'GET', path: '/v2/data', expect: { status: 200, body: { '$.ok': true } }, ...extra });
  const put = (name, extra = {}) => ({ name, method: 'PUT', path: '/v2/data', body: [{ value: 'fixed' }], expect: { status: 200 }, ...extra });
  const def = (tests) => ({ name: 'Fam', order: 5, tests });
  before(async () => { lib = await import('../src/derive.js'); });

  test('which tests are safe to repeat at another version, and why the others are not', () => {
    const why = (t) => lib.unsafeReason(t);
    assert.equal(why(get('read')), null, 'a read changes nothing');
    assert.equal(why(put('update')), null, 'the same update twice is the same update');
    assert.equal(why({ ...put('rejected'), expect: { status: 400 } }), null, 'a rejected request changes nothing');
    assert.equal(why({ name: 'x', method: 'POST', path: '/v2/data', body: {}, expect: { status: 404 } }), null, 'also a POST or DELETE, when it is rejected');
    assert.match(why({ name: 'x', method: 'POST', path: '/v2/data', body: {}, expect: { status: 201 } }), /create repeated at another version would collide/);
    assert.match(why({ name: 'x', method: 'DELETE', path: '/v2/data', expect: { status: 204 } }), /delete repeated/);
    // creates that CAN be repeated: a journal create (duplicates are accepted) and bulk commands that are not deletes
    const post = (path, body, status = 200) => ({ name: 'x', method: 'POST', path, body, expect: { status } });
    assert.equal(why(post('/v3/reporting-entities/{{vars.entityId}}/financial-periods/{{vars.financialPeriodId}}/journals?x=1', { referenceId: 'r' }, 201)), null, 'a journal create: the platform accepts duplicates');
    assert.equal(why(post('/v4/bulk/journals', [{ command: 'create', parameters: [{}] }, { command: 'edit', parameters: [{}] }])), null, 'a bulk create makes another item, a bulk edit sets the same values again');
    assert.equal(why(post('/v4/bulk/journals', [])), null, 'an empty list does nothing');
    assert.equal(why(post('/v4/bulk/journals', [{ command: 'frobnicate', parameters: [] }])), null, 'an unknown command does nothing');
    assert.match(why(post('/v4/bulk/journals', [{ command: 'delete', parameters: [{}] }])), /nothing left to delete/, 'a second delete finds nothing');
    assert.match(why(post('/v4/bulk/journals', [{ command: 'create', parameters: [] }, { command: 'delete', parameters: [] }])), /nothing left to delete/, 'an all-in-one request that holds a delete');
    assert.match(why(post('/v3/reporting-entities/{{vars.entityId}}/accounts', { code: 'a' }, 201)), /collide/, 'any other create may collide with what its source made');
    assert.match(why(put('random', { body: [{ value: '{{$randomString}}' }] })), /random values/);
    assert.equal(why({ ...put('bad id'), path: '/v2/data/{{$badGuid}}', expect: { status: 400 } }), null);
    assert.equal(why(put('constant kind of value', { path: '/v2/data/{{$badGuid}}' })), null, '{{$badGuid}} is a constant kind of value, not random data');
    assert.match(why(get('poll', { poll: { until: { '$.s': 'x' } } })), /polls/);
  });

  test('a copy is the same request at the lower version, right after its source, without anything that belongs to the source alone', () => {
    const src = get('Get data', {
      path: '/statutory-reporting/v2/reporting-entities/{{vars.entityId}}/data?rowId=true', description: 'reads', retries: 1,
      extract: { first: '$[0]' }, setVars: { k: 'v' }, provides: 'x', issue: 'defect at v2', headers: { 'X-A': '1' },
    });
    const out = lib.deriveLowerTests(def([src, get('Second')]));
    assert.deepEqual(out.tests.map((t) => t.name), ['Get data', 'Get data [V1]', 'Second', 'Second [V1]'], 'each copy follows its source');
    const copy = out.tests[1];
    assert.equal(copy.path, '/statutory-reporting/v1/reporting-entities/{{vars.entityId}}/data?rowId=true', 'only the version of the path changes, the query stays');
    assert.equal(copy.derivedFrom, 'Get data');
    assert.deepEqual(copy.expect, src.expect, 'the expectations start as the source\'s');
    assert.deepEqual(copy.headers, { 'X-A': '1' });
    assert.equal(copy.retries, 1);
    for (const k of ['extract', 'setVars', 'provides', 'issue', 'skip']) assert.equal(k in copy, false, `a copy has no ${k}`);
    assert.match(copy.description, /^Lower version copy of "Get data": the same request sent to V1\. .* Source: reads$/);
    assert.deepEqual(src.extract, { first: '$[0]' }, 'the source is not touched');
    assert.deepEqual(out.report, { sources: 2, copies: 2, restores: 0, kept: 0, byVersion: { v1: 2 }, notCopied: { unsafe: [], covered: 0, skipped: 0 } });
  });

  test('every version below the latest gets a copy (v4 -> v3, v2, v1), and a version the call already has real tests at is left alone', async () => {
    const { operationKey } = await import('../src/versions.js');
    const v4 = { ...get('Bulk'), path: '/v4/bulk' };
    const all = lib.deriveLowerTests(def([v4]));
    assert.deepEqual(all.tests.map((t) => t.path), ['/v4/bulk', '/v3/bulk', '/v2/bulk', '/v1/bulk']);
    assert.deepEqual(all.report.byVersion, { v3: 1, v2: 1, v1: 1 });
    const covered = lib.coveredVersions([{ tests: [{ ...v4, name: 'real v2 test', path: '/v2/bulk' }] }]);
    assert.ok(covered.has(`${operationKey(v4)}|2`) && !covered.has(`${operationKey(v4)}|4`), 'only the versions that have a real test are covered');
    const some = lib.deriveLowerTests(def([v4]), { covered });
    assert.deepEqual(some.tests.map((t) => t.path), ['/v4/bulk', '/v3/bulk', '/v1/bulk'], 'v2 is covered by a real test: not copied');
    assert.equal(some.report.notCopied.covered, 1);
    assert.equal(lib.coveredVersions([{ tests: [{ ...v4, name: 'copy', derivedFrom: 'x', path: '/v1/bulk' }] }]).has(`${operationKey(v4)}|1`), false, 'a generated copy does not count as real coverage');
  });

  test('what is not copied is reported: v1 calls, creates, random updates, skipped tests, and a call without a version in its path', () => {
    const tests = [
      { ...get('At v1'), path: '/v1/data' },                                                      // nothing below v1
      { name: 'Create', method: 'POST', path: '/v2/data', body: {}, expect: { status: 201 } },   // collides with its own source
      put('Random update', { body: [{ v: '{{$uuid}}' }] }),
      get('Skipped read', { skip: 'blocked' }),
      { ...get('Explicit only'), path: '/data', version: 'v3' },                                  // the version is not in the path: nothing to rewrite
      get('Fine'),
    ];
    const out = lib.deriveLowerTests(def(tests));
    assert.deepEqual(out.tests.map((t) => t.name), ['At v1', 'Create', 'Random update', 'Skipped read', 'Explicit only', 'Fine', 'Fine [V1]']);
    assert.deepEqual(out.report.notCopied.unsafe.map((u) => u.test), ['Create', 'Random update']);
    assert.equal(out.report.notCopied.skipped, 1);
    assert.equal(out.report.sources, 4, 'the tests above v1 that were looked at');
  });

  test('regenerating replaces the copies, never doubles them, and a name that is already taken gets a number', () => {
    const base = [get('A'), put('B')];
    const once = lib.deriveLowerTests(def(base)).tests;
    const twice = lib.deriveLowerTests(def(once)).tests;
    assert.deepEqual(twice, once, 'the second run gives exactly the first result');
    assert.deepEqual(lib.withoutCopies(twice), base, 'removing the copies gives the original list back');
    const clash = lib.deriveLowerTests(def([get('A'), get('A [V1]', { path: '/v1/other' })])).tests.map((t) => t.name);
    assert.deepEqual(clash, ['A', 'A [V1] (2)', 'A [V1]'], 'the real test keeps its name, the copy is renumbered and follows its source');
  });

  test('an update or bulk edit gets a restore step after its copies (a lower version may store the same values differently); a read or a create does not', async () => {
    assert.equal(lib.needsRestore(put('u')), true);
    assert.equal(lib.needsRestore({ name: 'e', method: 'POST', path: '/v4/b', body: [{ command: 'edit', parameters: [] }], expect: { status: 200 } }), true, 'a bulk edit');
    assert.equal(lib.needsRestore({ name: 'c', method: 'POST', path: '/v4/b', body: [{ command: 'create', parameters: [] }], expect: { status: 200 } }), false, 'a bulk create only adds');
    assert.equal(lib.needsRestore(get('r')), false);
    const out = lib.deriveLowerTests(def([{ ...put('Update'), path: '/v3/data' }, get('Read')]));
    assert.deepEqual(out.tests.map((t) => t.name), ['Update', 'Update [V2]', 'Update [V1]', 'Update [restore V3]', 'Read', 'Read [V1]']);
    const restore = out.tests[3];
    assert.equal(restore.path, '/v3/data', "the restore step goes to the source's own version");
    assert.deepEqual([restore.derivedFrom, restore.method, restore.body], ['Update', 'PUT', [{ value: 'fixed' }]]);
    assert.match(restore.description, /^Restores the data after the lower-version copies of "Update"/);
    assert.deepEqual([out.report.copies, out.report.restores], [3, 1]);
    // a copy and its restore step are lower-version tests, whatever version their path has
    const { isLatestVersion, latestIndex } = await import('../src/versions.js');
    const idx = latestIndex(out.tests);
    assert.deepEqual(out.tests.map((t) => isLatestVersion(t, idx)), [true, false, false, false, true, false]);
  });

  test('regenerating keeps the copies that exist (adjusted expectations survive), drops orphans, and regenerate: true starts over', () => {
    const base = [get('A'), put('B')];
    const made = lib.deriveLowerTests(def(base)).tests;
    const adjusted = made.map((t) => (t.name === 'A [V1]' ? { ...t, expect: { status: 200, body: { '$.ok': 'adjusted for v1' } } } : t));
    const again = lib.deriveLowerTests(def(adjusted));
    assert.deepEqual(again.tests, adjusted, 'the adjusted copy is kept as it is');
    assert.equal(again.report.kept, 3, 'A [V1], B [V1] and the restore step were already there');
    assert.deepEqual(lib.deriveLowerTests(def(adjusted), { regenerate: true }).tests, made, 'regenerate: every copy starts over as its source');
    // the source is gone (renamed or removed): its copies are dropped, the others stay
    const orphaned = adjusted.filter((t) => t.name !== 'A');
    assert.deepEqual(lib.deriveLowerTests(def(orphaned)).tests.map((t) => t.name), ['B', 'B [V1]', 'B [restore V2]']);
    // a copy is only kept for ITS source
    const stolen = adjusted.map((t) => (t.name === 'A [V1]' ? { ...t, derivedFrom: 'Something else' } : t));
    assert.deepEqual(lib.deriveLowerTests(def(stolen)).tests.find((t) => t.name === 'A [V1]').expect, get('A').expect, 'not kept: it belonged to another source, so it is made again from this one');
  });

  test('validate: derivedFrom must name a test of the same API; a copy is lower in the plan and marked in the API details', async () => {
    const ok = lib.deriveLowerTests(def([get('A')])).tests;
    assert.deepEqual(validateApi({ name: 'F', tests: ok }), []);
    const stale = [{ ...ok[1], derivedFrom: 'A renamed' }, ok[0]];
    assert.match(validateApi({ name: 'F', tests: stale }).join(), /derivedFrom must name a test of this API/);

    fs.writeFileSync(path.join(process.env.API_APIS_DIR, 'lowfam.json'), JSON.stringify({ name: 'LowFam', order: 80, dependsOn: ['Auth'], auth: { type: 'bearer', token: '{{vars.accessToken}}' }, tests: lib.deriveLowerTests(def([{ ...get('Read items'), path: '/v2/items' }, put('Update items', { path: '/v2/items' })])).tests }));
    try {
      const { planRun } = await import('../src/runner.js');
      const latest = planRun({ apis: ['LowFam'], versions: 'latest', dependencies: 'setup' }).plan.find((a) => a.name === 'LowFam');
      assert.deepEqual([latest.total, latest.setup, latest.latestTests, latest.lowerTests], [2, 0, 2, 0], 'latest only: no copy runs, not even the copy of the update as a "setup step" (it stores nothing and nobody needs it)');
      const negative = planRun({ apis: ['LowFam'], scenario: 'negative', dependencies: 'setup' }).plan.find((a) => a.name === 'LowFam');
      assert.equal(negative.total, 1, 'a negative run keeps the source update as its setup step, but not its copy');
      const all = planRun({ apis: ['LowFam'], dependencies: 'setup' }).plan.find((a) => a.name === 'LowFam');
      assert.deepEqual([all.total, all.latestTests, all.lowerTests], [5, 2, 3], 'with the lower versions every test runs, the restore step of the update too (it belongs to the lower pass)');
      const { getApiDetails } = await import('../src/viewer-api.js');
      assert.deepEqual(getApiDetails().find((a) => a.name === 'LowFam').tests.map((t) => [t.name, t.lower]), [['Read items', false], ['Read items [V1]', true], ['Update items', false], ['Update items [V1]', true], ['Update items [restore V2]', true]]);
    } finally { fs.rmSync(path.join(process.env.API_APIS_DIR, 'lowfam.json'), { force: true }); }
  });

  test('the command line: lower-versions copies, --dry-run writes nothing, --remove cleans, a second run changes nothing', async () => {
    const { spawn } = await import('node:child_process');
    const file = path.join(process.env.API_APIS_DIR, 'lowcli.json');
    const original = `${JSON.stringify({ name: 'LowCli', order: 81, tests: [{ ...get('Read'), path: '/v3/things' }, put('Update', { path: '/v3/things' })] }, null, 2)}\n`;
    fs.writeFileSync(file, original);
    const run = (...args) => new Promise((res) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'lower-versions', ...args], { env: process.env });
      let out = '';
      child.stdout.on('data', (c) => { out += c; }); child.stderr.on('data', (c) => { out += c; });
      child.on('close', (status) => res({ status, out }));
    });
    try {
      const dry = await run('--api', 'LowCli', '--dry-run');
      assert.equal(dry.status, 0, dry.out);
      assert.match(dry.out, /lowcli\.json: 4 lower-version test\(s\) \+ 1 restore step\(s\) from 2 test\(s\) above v1 \(V2 2, V1 2\), 0 already there and kept/);
      assert.equal(fs.readFileSync(file, 'utf8'), original, 'a dry run writes nothing');
      assert.equal((await run('--api', 'lowcli')).status, 0);
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(written.tests.map((t) => t.name), ['Read', 'Read [V2]', 'Read [V1]', 'Update', 'Update [V2]', 'Update [V1]', 'Update [restore V3]']);
      const again = fs.readFileSync(file, 'utf8');
      await run('--api', 'lowcli');
      assert.equal(fs.readFileSync(file, 'utf8'), again, 'running it again changes nothing');
      assert.match((await run('--api', 'lowcli', '--remove')).out, /removed 5 generated lower-version test\(s\)/);
      assert.equal(fs.readFileSync(file, 'utf8'), original, 'removing the copies restores the file exactly');
      const bad = await run('--api', 'No Such Api');
      assert.notEqual(bad.status, 0);
      assert.match(bad.out, /not found/);
      assert.notEqual((await run()).status, 0, 'an API has to be named');
    } finally { fs.rmSync(file, { force: true }); }
  });
});
