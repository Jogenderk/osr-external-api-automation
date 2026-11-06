import { isDeepStrictEqual } from 'node:util';
import Ajv from 'ajv';
import { query } from './jsonpath.js';

const ajv = new Ajv({ allErrors: true, strict: false });

export const OPERATORS = [
  'equals', 'notEquals', 'type', 'exists', 'contains', 'containsAll', 'notContains', 'matches',
  'gt', 'gte', 'lt', 'lte', 'length', 'sum', 'minLength', 'maxLength', 'in', 'notEmpty', 'every',
];

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const isOperatorObject = (r) =>
  r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).length > 0 &&
  Object.keys(r).every((k) => OPERATORS.includes(k));

const show = (v) => {
  const s = JSON.stringify(v);
  return s && s.length > 80 ? `${s.slice(0, 77)}...` : s;
};

/** Evaluate one rule against an actual value. Returns an array of failure messages (empty = pass). */
export function evaluate(actual, found, rule) {
  if (!isOperatorObject(rule)) {
    if (!found) return ['value not found'];
    return isDeepStrictEqual(actual, rule) ? [] : [`expected ${show(rule)}, got ${show(actual)}`];
  }
  const fails = [];
  for (const [op, arg] of Object.entries(rule)) {
    if (op === 'exists') {
      if (found !== arg) fails.push(arg ? 'expected to exist' : 'expected not to exist');
      continue;
    }
    if (!found) { fails.push(`${op}: value not found`); continue; }
    switch (op) {
      case 'equals': if (!isDeepStrictEqual(actual, arg)) fails.push(`expected ${show(arg)}, got ${show(actual)}`); break;
      case 'notEquals': if (isDeepStrictEqual(actual, arg)) fails.push(`expected not ${show(arg)}`); break;
      case 'type': {
        const t = typeOf(actual);
        const ok = arg === 'integer' ? Number.isInteger(actual) : t === arg;
        if (!ok) fails.push(`expected type ${arg}, got ${t}`);
        break;
      }
      case 'contains': {
        const ok = typeof actual === 'string' ? actual.includes(String(arg))
          : Array.isArray(actual) ? actual.some((x) => isDeepStrictEqual(x, arg)) : false;
        if (!ok) fails.push(`expected to contain ${show(arg)}, got ${show(actual)}`);
        break;
      }
      case 'containsAll': {
        const wanted = [].concat(arg);
        const has = (x) => (typeof actual === 'string' ? actual.includes(String(x)) : Array.isArray(actual) && actual.some((y) => isDeepStrictEqual(y, x)));
        const missing = wanted.filter((x) => !has(x));
        if (missing.length) fails.push(`missing ${missing.length} of ${wanted.length}: ${show(missing)}`);
        break;
      }
      case 'notContains': {
        const has = typeof actual === 'string' ? actual.includes(String(arg))
          : Array.isArray(actual) ? actual.some((x) => isDeepStrictEqual(x, arg)) : false;
        if (has) fails.push(`expected not to contain ${show(arg)}`);
        break;
      }
      case 'matches': if (!new RegExp(arg).test(String(actual))) fails.push(`expected ${show(actual)} to match /${arg}/`); break;
      case 'gt': if (!(actual > arg)) fails.push(`expected ${show(actual)} > ${arg}`); break;
      case 'gte': if (!(actual >= arg)) fails.push(`expected ${show(actual)} >= ${arg}`); break;
      case 'lt': if (!(actual < arg)) fails.push(`expected ${show(actual)} < ${arg}`); break;
      case 'lte': if (!(actual <= arg)) fails.push(`expected ${show(actual)} <= ${arg}`); break;
      case 'length': if (actual?.length !== arg) fails.push(`expected length ${arg}, got ${actual?.length}`); break;
      case 'sum': {
        const total = Array.isArray(actual) ? actual.reduce((s, x) => s + Number(x), 0) : NaN;
        if (!(Math.abs(total - arg) < 1e-9)) fails.push(`expected sum ${arg}, got ${total}`);
        break;
      }
      case 'minLength': if (!(actual?.length >= arg)) fails.push(`expected length >= ${arg}, got ${actual?.length}`); break;
      case 'maxLength': if (!(actual?.length <= arg)) fails.push(`expected length <= ${arg}, got ${actual?.length}`); break;
      case 'in': if (!arg.some((x) => isDeepStrictEqual(x, actual))) fails.push(`expected one of ${show(arg)}, got ${show(actual)}`); break;
      case 'notEmpty': {
        const empty = actual === '' || actual == null || (Array.isArray(actual) && !actual.length) ||
          (typeof actual === 'object' && !Array.isArray(actual) && !Object.keys(actual).length);
        if (arg && empty) fails.push('expected not empty');
        break;
      }
      case 'every': {
        if (!Array.isArray(actual)) { fails.push('every: value is not an array'); break; }
        actual.forEach((item, i) => {
          evaluate(item, true, arg).forEach((m) => fails.push(`[${i}] ${m}`));
        });
        break;
      }
    }
  }
  return fails;
}

/**
 * Run all `expect` checks for a response.
 * response: { status, headers (lowercased names), text, json, durationMs }
 */
export function checkExpectations(expect = {}, response) {
  const results = [];
  const add = (desc, fails, info = {}) => results.push({ desc, pass: fails.length === 0, message: fails.join('; '), ...info });

  if (expect.status !== undefined) {
    const allowed = Array.isArray(expect.status) ? expect.status : [expect.status];
    add(`status is ${allowed.join(' or ')}`, allowed.includes(response.status) ? [] : [`got ${response.status}`], { expected: allowed.length === 1 ? allowed[0] : allowed, actual: response.status });
  }
  if (expect.maxTimeMs !== undefined) {
    // A time limit is a PERFORMANCE WARNING, never a failure (the user's decision): the check passes; when the limit is exceeded it carries `warn`
    // and the runner marks the test as over its limit (shown as "slow", counted in summary.slower), the status stays what the other checks say.
    const over = response.durationMs > expect.maxTimeMs;
    add(`response time <= ${expect.maxTimeMs}ms`, [], {
      expected: `<= ${expect.maxTimeMs}ms`, actual: `${response.durationMs}ms`,
      ...(over ? { warn: { ms: response.durationMs, limitMs: expect.maxTimeMs }, message: `took ${response.durationMs}ms: over the limit (a warning, not a failure)` } : {}),
    });
  }
  for (const [name, rule] of Object.entries(expect.headers ?? {})) {
    const actual = response.headers[name.toLowerCase()];
    add(`header ${name}`, evaluate(actual, actual !== undefined, rule), { expected: rule, actual });
  }
  if (expect.bytes !== undefined) { // size of the body in bytes (a downloaded file): a number or a rule such as { "gt": 1000 }
    add('response size in bytes', evaluate(response.bytes, response.bytes !== undefined, expect.bytes), { expected: expect.bytes, actual: response.bytes });
  }
  if (expect.bodyEmpty !== undefined) {
    const empty = response.text.trim() === '';
    add(expect.bodyEmpty ? 'response body is empty' : 'response body is not empty',
      empty === expect.bodyEmpty ? [] : [empty ? 'body is empty' : `got ${response.text.slice(0, 120)}`],
      { expected: expect.bodyEmpty ? '(empty)' : '(not empty)', actual: empty ? '(empty)' : response.text.slice(0, 160) });
  }
  if (expect.bodyContains !== undefined) {
    const parts = Array.isArray(expect.bodyContains) ? expect.bodyContains : [expect.bodyContains];
    for (const p of parts) add(`body contains "${p}"`, response.text.includes(p) ? [] : ['text not found in body'], { expected: p });
  }
  for (const [path, rule] of Object.entries(expect.body ?? {})) {
    if (response.json === undefined) { add(`body ${path}`, ['response body is not JSON']); continue; }
    try {
      const { found, value } = query(response.json, path);
      add(`body ${path}`, evaluate(value, found, rule), { expected: rule, actual: found ? value : undefined });
    } catch (e) {
      add(`body ${path}`, [e.message]);
    }
  }
  if (expect.schema) {
    if (response.json === undefined) add('body matches JSON schema', ['response body is not JSON']);
    else {
      const validate = ajv.compile(expect.schema);
      const ok = validate(response.json);
      add('body matches JSON schema', ok ? [] : validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`));
    }
  }
  return results;
}
