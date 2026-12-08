// Executes ONE test: resolve templates, build the request, send it (with token refresh and polling),
// evaluate the assertions and collect the values to extract.
import { resolve } from './template.js';
import { applyAuth } from './auth.js';
import { checkExpectations, evaluate } from './assertions.js';
import { query } from './jsonpath.js';
import { redactHeaders, redactBody, limitBody, maskAssertion } from './redact.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Thrown when the user stops the run while a test is polling: the runner records that test as skipped, not failed. */
export class RunStopped extends Error {
  constructor() { super('Stopped by the user'); this.name = 'RunStopped'; }
}

const BINARY_PREFIXES = ['image/', 'audio/', 'video/', 'application/pdf', 'application/octet-stream', 'application/zip', 'application/gzip', 'application/msword', 'application/vnd.'];
/** Content types whose body is read as bytes instead of text (PDF, images, archives, office files...). */
export const isBinaryType = (contentType) => { const ct = String(contentType ?? '').toLowerCase(); return BINARY_PREFIXES.some((p) => ct.startsWith(p)); };
const printable = (s) => [...s].map((c) => (c >= ' ' && c <= '~' ? c : '.')).join('');

/**
 * spec: "status" | "header:Name" | "$.json.path" | { path, pick }
 * pick = the index to keep from a list result (e.g. a filter match), or "random" for a random element of the list
 * (an empty list gives undefined, which the runner reports as "value not found").
 */
export function extractValue(rawSpec, response) {
  const { path, pick } = typeof rawSpec === 'string' ? { path: rawSpec } : rawSpec;
  if (path === 'status') return response.status;
  if (path.startsWith('header:')) return response.headers[path.slice(7).toLowerCase()];
  if (response.json === undefined) return undefined;
  const { value } = query(response.json, path);
  if (pick === 'random' && Array.isArray(value)) return value[Math.floor(Math.random() * value.length)];
  return pick !== undefined && Array.isArray(value) ? value[pick] : value;
}

/**
 * True for a 401 whose body says the token expired, e.g.
 * {"type": ".../#keymanagement.service.access_token_expired", "title": "Access Token expired", "status": 401}.
 * A plain "Invalid token" 401 is NOT an expiry: it is a real auth failure and must not trigger a refresh.
 */
export function isTokenExpired(res) {
  if (res.status !== 401) return false;
  const j = res.json;
  const text = j && typeof j === 'object'
    ? [j.type, j.title, j.detail, j.message, j.error, j.error_description].filter((v) => typeof v === 'string').join(' ')
    : (res.text ?? '');
  return /expir/i.test(text);
}

/**
 * The headers of a request. Sources, later ones win: the defaults, the environment (config.environments.<env>.headers: sent with EVERY request, e.g.
 * X-Lonestar-Cmid, which a client of a "CM ON" tenant must send), the API (headers), the test (headers). Names are not case sensitive; a value of null
 * drops a header that an earlier source set (a test can check a call without one; every API, the token API too, sends the environment's headers otherwise).
 */
function buildHeaders(api, t, ctx) {
  const merged = {};
  for (const source of [{ accept: 'application/json' }, resolve(ctx.headers ?? {}, ctx), resolve(api.headers ?? {}, ctx), t.headers ?? {}]) {
    for (const [name, value] of Object.entries(source)) merged[name.toLowerCase()] = value;
  }
  return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null).map(([k, v]) => [k, String(v)]));
}

function buildBody(t, method, headers) {
  if (t.form !== undefined) {
    headers['content-type'] ??= 'application/x-www-form-urlencoded';
    return new URLSearchParams(Object.entries(t.form).map(([k, v]) => [k, String(v)]));
  }
  if (t.rawBody !== undefined) return String(t.rawBody);
  if (t.body !== undefined && !['GET', 'HEAD'].includes(method)) {
    headers['content-type'] ??= 'application/json';
    return typeof t.body === 'string' ? t.body : JSON.stringify(t.body);
  }
  return undefined;
}

function buildUrl(baseUrl, t, queryParams) {
  const base = t.url ?? `${baseUrl}${t.path.startsWith('/') || !t.path ? '' : '/'}${t.path}`;
  const url = new URL(base);
  for (const [k, v] of Object.entries(queryParams)) {
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, String(x)));
    else url.searchParams.set(k, String(v));
  }
  return url;
}

// Transport failures. "Never sent": the request did not leave this machine, so repeating it cannot duplicate anything (any method).
// "Ambiguous": the server may have processed it, so only idempotent reads are repeated.
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const AMBIGUOUS = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'ETIMEDOUT', 'EPIPE']);
const DEFAULT_NETWORK_DELAYS = [2000, 5000, 10000, 20000];

async function fetchWithNetworkRetry(url, init, { method, timeoutMs, delays, counter }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const code = e.cause?.code ?? e.code;
      const read = method === 'GET' || method === 'HEAD';
      // reset while the TLS handshake was still going on: nothing reached the server yet, so even a POST can be repeated
      const handshake = /before secure TLS connection was established/.test(e.cause?.message ?? '');
      const retryable = NEVER_SENT.has(code) || handshake || (read && (AMBIGUOUS.has(code) || e.name === 'TimeoutError'));
      if (!retryable || attempt >= delays.length) throw e;
      counter.n++;
      await sleep(delays[attempt]);
    }
  }
}

function makeSender({ url, method, headers, body, t, timeoutMs, request, network }) {
  return async () => {
    const started = performance.now();
    let res;
    try {
      res = await fetchWithNetworkRetry(url, { method, headers, body, redirect: t.followRedirects === false ? 'manual' : 'follow' }, { method, timeoutMs, ...network });
    } catch (e) {
      const reason = e.name === 'TimeoutError' ? `request timed out after ${timeoutMs}ms` : (e.cause?.message ?? e.message);
      const err = new Error(`Request failed: ${reason}`);
      err.request = request;
      err.networkRetries = network.counter.n;
      throw err;
    }
    // A binary body (PDF, image, zip...) is read as bytes: `text` is then its latin1 form (one character per byte, so "%PDF-" and "%%EOF" can be
    // checked with bodyContains) and `bytes` its size. Everything else is read as text, and parsed when it is JSON.
    const binary = isBinaryType(res.headers.get('content-type'));
    let text, bytes, json;
    if (binary) {
      const buf = Buffer.from(await res.arrayBuffer());
      text = buf.toString('latin1');
      bytes = buf.length;
    } else {
      text = await res.text();
      bytes = Buffer.byteLength(text);
    }
    const durationMs = Math.round(performance.now() - started);
    if (!binary) { try { json = text ? JSON.parse(text) : undefined; } catch { /* non-JSON body */ } }
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, json, durationMs, binary, bytes };
  };
}

/** True when every `path: rule` pair holds for the response body. */
function holds(rules, response) {
  return Object.entries(rules ?? {}).every(([p, rule]) => {
    if (response.json === undefined) return false;
    const { found, value } = query(response.json, p);
    return evaluate(value, found, rule).length === 0;
  });
}

/** The rule of the suite (the user): a poll asks every 2000 ms, at most 100 times (about 200 seconds), then the test FAILS. */
export const PollDefaults = { intervalMs: 2000, maxAttempts: 100 };

/**
 * poll: repeat the same request until `until` holds (e.g. an async operation reaches "Success").
 * Stops early when `abortOn` matches (a terminal failure state) or the server answers with an error status.
 */
async function pollUntil(cfg, first, send, shouldStop, onPoll) {
  const { until, abortOn, intervalMs = PollDefaults.intervalMs, maxAttempts = PollDefaults.maxAttempts } = cfg;
  let response = first;
  let polls = 1;
  onPoll?.(polls, maxAttempts);
  while (!holds(until, response) && !(abortOn && holds(abortOn, response)) && response.status < 400 && polls < maxAttempts) {
    // "every intervalMs": the wait is what is left of the interval after the request itself (a 1.1 s answer + a 2 s wait made 100 polls last 310 s, not 200)
    await sleep(Math.max(0, intervalMs - (Number(response.durationMs) || 0)));
    if (shouldStop?.()) throw new RunStopped();
    response = await send();
    polls++;
    onPoll?.(polls, maxAttempts);
  }
  const met = holds(until, response);
  return {
    response,
    assertion: {
      desc: `poll every ${intervalMs}ms (max ${maxAttempts}) until ${JSON.stringify(until)}`,
      pass: met,
      message: met ? '' : `not reached after ${polls} request(s); last HTTP ${response.status} ${(response.text ?? '').slice(0, 200)}`,
      polls,
    },
  };
}

export async function executeTest(api, test, ctx, baseUrl, settings, opts = {}) {
  const timeoutMs = test.timeoutMs ?? api.timeoutMs ?? settings.timeoutMs;

  // setVars: values generated ONCE before the request and stored globally (e.g. a dynamic code/name),
  // so body, expectations and every later test/API see the identical value. Entries resolve in order.
  for (const [k, v] of Object.entries(test.setVars ?? {})) ctx.vars[k] = resolve(v, ctx);
  const { setVars, ...rest } = test;
  const t = resolve(rest, ctx); // resolved late so earlier extractions are available

  const headers = buildHeaders(api, t, ctx);
  const queryParams = { ...resolve(api.query ?? {}, ctx), ...(t.query ?? {}) };
  const authOf = () => (test.auth !== undefined ? resolve(test.auth, ctx) : resolve(api.auth, ctx));
  await applyAuth(authOf(), headers, queryParams, timeoutMs);
  // Token refresh applies to bearer auth only (the token lives in a header we can rewrite); never for auth:"none".
  const canRefresh = Boolean(ctx.refreshToken) && !opts.noRefresh && authOf()?.type === 'bearer';

  const url = buildUrl(baseUrl, t, queryParams);
  const method = t.method.toUpperCase();
  const body = buildBody(t, method, headers);
  const request = {
    method, url: url.toString(), headers: redactHeaders(headers),
    body: redactBody(t.body ?? t.form ?? (t.rawBody !== undefined ? '[raw body]' : undefined)),
  };
  const network = { delays: settings.networkRetryDelaysMs ?? DEFAULT_NETWORK_DELAYS, counter: { n: 0 } };
  const send = makeSender({ url, method, headers, body, t, timeoutMs, request, network });

  // If the API answers "access token expired": re-run the token-generation test (config.tokenRefresh), which stores the
  // new token in {{vars.accessToken}}, re-apply auth and resend the same request. Also covers long polls.
  let refreshes = 0;
  let refreshReason;
  const sendAuthed = async () => {
    let r = await send();
    while (canRefresh && isTokenExpired(r) && refreshes < 2) {
      refreshReason = r.json?.title ?? r.json?.detail ?? 'access token expired';
      await ctx.refreshToken();
      refreshes++;
      await applyAuth(authOf(), headers, queryParams, timeoutMs);
      r = await send();
    }
    return r;
  };

  let response = await sendAuthed();
  let pollAssertion;
  if (t.poll) ({ response, assertion: pollAssertion } = await pollUntil(t.poll, response, sendAuthed, opts.shouldStop, opts.onPoll));

  const assertions = checkExpectations(t.expect, response).map(maskAssertion);
  if (pollAssertion) assertions.unshift(pollAssertion);

  const extracted = {};
  for (const [name, spec] of Object.entries(t.extract ?? {})) {
    const value = extractValue(spec, response);
    if (value === undefined) {
      assertions.push({ desc: `extract ${name} from ${typeof spec === 'string' ? spec : spec.path}`, pass: false, message: 'value not found in response' });
    } else {
      extracted[name] = value;
    }
  }

  // a binary body is never written to the report as text: size, type and the first characters (e.g. "%PDF-1.7") are enough to see what came back
  const shown = response.binary
    ? { binary: true, bytes: response.bytes, contentType: response.headers['content-type'], startsWith: printable(response.text.slice(0, 12)) }
    : response.json !== undefined ? redactBody(response.json) : response.text.slice(0, 5000);
  return {
    request,
    response: { status: response.status, headers: redactHeaders(response.headers), durationMs: response.durationMs, bytes: response.bytes, body: limitBody(shown, settings.reportBodyLimit) },
    assertions, extracted,
    ...(refreshes ? { tokenRefresh: { count: refreshes, reason: refreshReason, api: ctx.tokenRefreshApi } } : {}),
    ...(network.counter.n ? { networkRetries: network.counter.n } : {}),
  };
}
