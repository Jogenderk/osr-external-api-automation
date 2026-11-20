import { randomUUID, randomBytes } from 'node:crypto';

const INLINE = /\{\{\s*([^}]+?)\s*\}\}/g;
const WHOLE = /^\{\{\s*([^}]+?)\s*\}\}$/;

const DYNAMIC = {
  $uuid: () => randomUUID(),
  $timestamp: () => Date.now(),
  $isoDate: () => new Date().toISOString(),
  $randomInt: () => Math.floor(Math.random() * 1_000_000),
  $randomString: () => randomBytes(6).toString('hex'),
  // a random calendar date as text "YYYY-MM-DD" between 2000-01-01 and 2040-12-31 (always a real date)
  $randomDate: () => new Date(Date.UTC(2000, 0, 1) + Math.floor(Math.random() * (Date.UTC(2040, 11, 31) - Date.UTC(2000, 0, 1)))).toISOString().slice(0, 10),
  // the TEXT "true" or "false" (how the DC data API stores a Boolean element); a whole-string placeholder keeps it a string
  $randomBoolean: () => (Math.random() < 0.5 ? 'true' : 'false'),
  // an id that LOOKS like a real GUID but is invalid: one hex digit is replaced by a non-hex letter (for "malformed id" tests)
  $badGuid: () => {
    const chars = [...randomUUID()];
    const positions = chars.map((c, i) => (c === '-' ? -1 : i)).filter((i) => i >= 0);
    chars[positions[Math.floor(Math.random() * positions.length)]] = 'ghjkmnpqrstuvwxyz'[Math.floor(Math.random() * 17)];
    return chars.join('');
  },
};

function lookup(expr, ctx) {
  // {{vars.n|text}}: the value as TEXT even when the placeholder is the whole string (a lone placeholder otherwise keeps its type: 1 stays a number)
  const cast = expr.match(/^(.+?)\s*\|\s*text$/);
  if (cast) return String(lookup(cast[1], ctx));
  // {{vars.startDate|usDate}}: a date written "2024-01-31" (a time after it is ignored) as "01/31/2024" - how V1 of the DC data API writes a date
  const us = expr.match(/^(.+?)\s*\|\s*usDate$/);
  if (us) {
    const text = String(lookup(us[1], ctx)), d = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(text);
    if (!d) throw new Error(`{{${expr}}}: "${text}" is not a date like 2024-01-31`);
    return `${d[2]}/${d[3]}/${d[1]}`;
  }
  if (expr.startsWith('$')) {
    const fn = DYNAMIC[expr];
    if (!fn) throw new Error(`Unknown dynamic variable {{${expr}}}`);
    return fn();
  }
  const [scope, ...rest] = expr.split('.');
  if (!['env', 'vars', 'config'].includes(scope)) {
    throw new Error(`Unknown variable scope in {{${expr}}} (use env., vars., config. or $dynamic)`);
  }
  let cur = ctx[scope];
  const keys = scope === 'env' ? [rest.join('.')] : rest;
  for (const k of keys) {
    cur = cur == null ? undefined : cur[k];
  }
  if (cur === undefined || cur === null || cur === '') {
    throw new Error(`Unresolved variable {{${expr}}}`);
  }
  return cur;
}

const resolveKey = (k, ctx) => (k.includes('{{') ? String(resolve(k, ctx)) : k);

/** Recursively resolve {{...}} placeholders. A value that is exactly one placeholder keeps its native type. */
export function resolve(value, ctx) {
  if (typeof value === 'string') {
    const whole = value.match(WHOLE);
    if (whole) return lookup(whole[1], ctx);
    return value.replace(INLINE, (_, expr) => String(lookup(expr, ctx)));
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, ctx));
  if (value && typeof value === 'object') {
    // {"$merge": [objA, objB, ...]} -> one object, later entries override earlier ones (e.g. a saved response object + edits)
    if (Object.keys(value).length === 1 && Array.isArray(value.$merge)) {
      return Object.assign({}, ...value.$merge.map((part) => {
        const obj = resolve(part, ctx);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('$merge entries must resolve to objects');
        return obj;
      }));
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [resolveKey(k, ctx), resolve(v, ctx)]));
  }
  return value;
}
