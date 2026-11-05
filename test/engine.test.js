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
    assert.equal(lines[0].slice(1), 'API,Step,Scenario,Test,Status,Method,URL,HTTP status,Duration ms,Failed checks,Error,Root cause (issue),Skip reason,Request body,Response body');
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
    assert.deepEqual(second.testsFor(second.selected.find((e) => e.def.name === 'Items')).map((i) => i.test.name), ['Create item', 'List shows the item']);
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
    assert.equal(r.apis.find((a) => a.name === 'Items').tests.length, 2);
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
      assert.equal((await call('/api/runs/x', { method: 'PATCH', headers: good, body: JSON.stringify({ name: 'n' }) })).status, 404);
      assert.equal((await call('/api/runs', { method: 'DELETE', headers: good })).status, 405);
    } finally { child.kill(); }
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
