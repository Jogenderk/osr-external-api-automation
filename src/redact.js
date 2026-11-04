// Everything that is written to disk (reports) or shown in the run viewer goes through here first.
const SENSITIVE_HEADERS = new Set(['authorization', 'x-api-key', 'api-key', 'cookie', 'set-cookie', 'proxy-authorization']);

/** Keys whose string values are secrets: client secrets, passwords, tokens, API keys. */
export const SENSITIVE_KEY = /secret|password|passwd|access[-_]?token|refresh[-_]?token|id[-_]?token|^token$|api[-_]?key|authorization/i;

export const redactHeaders = (headers) =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADERS.has(k.toLowerCase()) ? '***' : v]));

/** Masks secret-looking fields in request/response bodies. */
export function redactBody(value) {
  if (Array.isArray(value)) return value.map(redactBody);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
      [k, SENSITIVE_KEY.test(k) && typeof v === 'string' ? '***' : redactBody(v)]));
  }
  return value;
}

/** The field an assertion checks: "body $.data[0].token" -> "token", "header authorization" -> "authorization". */
const checkedField = (desc) => desc.replace(/^(body|header)\s+/, '').split(/[.[\]'"\s]+/).filter(Boolean).pop() ?? desc;

/** Assertions keep expected/actual for the viewer; mask them when the checked field is itself a secret. */
export const maskAssertion = (a) => (SENSITIVE_KEY.test(checkedField(a.desc)) || SENSITIVE_KEY.test(a.desc)
  ? { ...a, ...('expected' in a ? { expected: '***' } : {}), ...(a.actual !== undefined ? { actual: '***' } : {}) }
  : a);

/** Keeps report files small: a body above `maxChars` is replaced by a marker object with a preview. */
export function limitBody(value, maxChars) {
  if (!maxChars || value === undefined) return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length <= maxChars) return value;
  return { _truncated: true, originalChars: text.length, preview: text.slice(0, maxChars) };
}
