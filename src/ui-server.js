#!/usr/bin/env node
// Local run viewer: serves ui/index.html plus a small READ-ONLY JSON API over reports/<run>/results.json.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseArgs } from 'node:util';
import { exec } from 'node:child_process';
import { ROOT } from './paths.js';
import { listRuns, readLive, runFile, runStat } from './runs.js';
import { exportContent } from './export.js';
import { getCatalog, previewPlan, startRun, startRuns, setDefaultAssertions, controlRun, renameRunApi, deleteRunsApi, getApiDetails, getApiDefinition, getApiGroups, getApiSamples, warmSamples } from './viewer-api.js';

const { values } = parseArgs({ options: { port: { type: 'string', short: 'p' }, host: { type: 'string' }, 'no-open': { type: 'boolean' } } });
const PORT = Number(values.port ?? process.env.UI_PORT ?? 4173);
const HOST = values.host ?? '127.0.0.1'; // localhost only: reports contain request/response data
const INDEX = path.join(ROOT, 'ui', 'index.html');
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`, `${HOST}:${PORT}`]);

const STARTED = new Date().toISOString();
const SRC_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
/** True when a source file THIS server runs on is newer than the process: the running server is outdated. */
const WATCHED = ['ui-server.js', 'assertion-sets.js', 'runs.js', 'paths.js', 'export.js', 'viewer-api.js', 'control.js', 'names.js', 'runner.js', 'groups.js', 'baseline.js', 'versions.js', 'store.js', 'when.js'];
function sourceChanged() {
  try { return WATCHED.some((f) => fs.statSync(path.join(SRC_DIR, f)).mtimeMs > Date.parse(STARTED)); } catch { return false; }
}

const SECURITY = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  // the page is one file with inline script/style and talks only to this origin
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function send(req, res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  let payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const headers = { 'content-type': type, ...SECURITY, ...extra };
  if (payload.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
    payload = zlib.gzipSync(payload);
    headers['content-encoding'] = 'gzip';
  }
  res.writeHead(code, headers);
  res.end(payload);
}

// Starting and controlling runs changes data on the environment, so it is only possible from this machine and only from the viewer page itself.
const CAN_RUN = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`, `http://${HOST}:${PORT}`]);

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 65_536) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        resolve(body);
      } catch { reject(Object.assign(new Error('the body must be a JSON object'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/**
 * POST /api/runs (start one run: everything, { apis }, or { group }; { groups: [...] } starts one run per group, all at once, and answers { runs: [...] }),
 * POST /api/runs/:id/control (pause|resume|stop|kill), PATCH /api/runs/:id (rename),
 * POST /api/runs/delete { ids: [...] } (delete saved runs from the history: a run that executes is skipped; answers { deleted, skipped }),
 * POST /api/assertions/default { value: 'standard' | '2026.09' | null } (the assertion set a run uses when it is not told one; null = each environment as configured).
 */
async function handleWrite(req, res, url) {
  if (!CAN_RUN) return send(req, res, 403, { error: 'Starting and controlling runs is only enabled when the viewer listens on localhost' });
  // cross-site protection: the viewer page sends its own Origin and a custom header, which a page on another site cannot do
  if (!ORIGINS.has(req.headers.origin ?? '') || req.headers['x-viewer'] !== '1' || !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    return send(req, res, 403, { error: 'forbidden' });
  }
  let body;
  try { body = await readJson(req); } catch (e) { return send(req, res, e.status ?? 400, { error: e.message }); }
  try {
    if (req.method === 'POST' && url.pathname === '/api/runs') return send(req, res, 201, body.groups !== undefined ? await startRuns(body) : await startRun(body));
    if (req.method === 'POST' && url.pathname === '/api/runs/delete') return send(req, res, 200, deleteRunsApi(body.ids));
    if (req.method === 'POST' && url.pathname === '/api/assertions/default') return send(req, res, 200, setDefaultAssertions(body.value));
    const ctl = url.pathname.match(/^\/api\/runs\/([^/]+)\/control$/);
    if (req.method === 'POST' && ctl) return send(req, res, 200, controlRun(decodeURIComponent(ctl[1]), body.command));
    const one = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (req.method === 'PATCH' && one) return send(req, res, 200, renameRunApi(decodeURIComponent(one[1]), body.name));
    return send(req, res, 404, { error: 'not found' });
  } catch (e) {
    return send(req, res, e.status ?? 500, { error: e.message, ...(e.extra ?? {}) });
  }
}

const server = http.createServer((req, res) => {
  try {
    // DNS-rebinding guard: a web page on another origin must not be able to read run data through this port
    if (!ALLOWED_HOSTS.has(req.headers.host ?? '')) return send(req, res, 403, { error: 'forbidden host' });
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' || req.method === 'PATCH') {
      handleWrite(req, res, url).catch((e) => send(req, res, 500, { error: e.message }));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, { error: 'method not allowed' });
    if (url.pathname === '/favicon.ico') { res.writeHead(204, SECURITY); return res.end(); }
    if (url.pathname === '/' || url.pathname === '/index.html') return send(req, res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    if (url.pathname === '/api/runs') return send(req, res, 200, listRuns());
    // lets the page notice a server that was started BEFORE the code changed (node does not reload itself): it then shows "restart npm run ui"
    if (url.pathname === '/api/info') return send(req, res, 200, { app: 'api-run-viewer', version: 4, features: ['live', 'etag', 'control', 'plan', 'apis', 'group-runs', 'delete-runs', 'versions', 'version-marks', 'assertions'], canRun: CAN_RUN, startedAt: STARTED, srcChanged: sourceChanged() });
    // what can be run (APIs with their test counts, the API groups, environments, the pre-test) and a preview of a selection:
    // ?api=<name>&api=<name>&scenario=all|positive|negative&version=v1&version=v2&env=<name>&assertions=<standard|2026.09|...>, or ?group=<tag> (one group), or ?group=<tag>&group=<tag> (the groups run side by side)
    // /api/plan?env=<name>&assertions=<set>: the catalog with its test counts worked out for that environment and assertion set (the viewer asks again when the set changes)
    if (url.pathname === '/api/plan') {
      try { return send(req, res, 200, getCatalog({ env: url.searchParams.get('env') ?? undefined, assertions: url.searchParams.get('assertions') ?? undefined })); } catch (e) { return send(req, res, e.status ?? 500, { error: e.message }); }
    }
    // the APIs tab: every API with its tests and their last result; /api/apis/<file> is the whole definition file
    if (url.pathname === '/api/apis') return send(req, res, 200, getApiDetails());
    // the tabs of the APIs tab ("Reporting Entity APIs", "Template Entity APIs"): config.groups, an API belongs to the group whose tag it carries
    if (url.pathname === '/api/groups') return send(req, res, 200, getApiGroups());
    // sample request + response of every test of one API: from the newest runs that executed it, plus the definition's request template
    const apiSamples = url.pathname.match(/^\/api\/apis\/([^/]+)\/samples$/);
    if (apiSamples) {
      try { return send(req, res, 200, getApiSamples(decodeURIComponent(apiSamples[1]))); } catch (e) { return send(req, res, e.status ?? 500, { error: e.message }); }
    }
    const apiFile = url.pathname.match(/^\/api\/apis\/([^/]+)$/);
    if (apiFile) {
      try { return send(req, res, 200, getApiDefinition(decodeURIComponent(apiFile[1]))); } catch (e) { return send(req, res, e.status ?? 500, { error: e.message }); }
    }
    if (url.pathname === '/api/plan/preview') {
      try {
        const picked = url.searchParams.getAll('group');
        return send(req, res, 200, previewPlan({
          apis: url.searchParams.getAll('api'), scenario: url.searchParams.get('scenario') ?? 'all', env: url.searchParams.get('env') ?? undefined, assertions: url.searchParams.get('assertions') ?? undefined,
          ...(url.searchParams.has('version') ? { versions: url.searchParams.getAll('version') } : {}),   // &version=v1&version=v3 (none = every version)
          ...(picked.length ? { groups: picked } : {}),
        }));
      } catch (e) { return send(req, res, e.status ?? 500, { error: e.message }); }
    }
    const liveMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/live$/);
    if (liveMatch) {
      const data = readLive(decodeURIComponent(liveMatch[1]));
      return data ? send(req, res, 200, data) : send(req, res, 404, { error: 'no live status for this run' });
    }
    // download of a finished run: ?format=html (default; the whole viewer with the data embedded, opens anywhere) or ?format=csv
    const exp = url.pathname.match(/^\/api\/runs\/([^/]+)\/export$/);
    if (exp) {
      try {
        const x = exportContent(decodeURIComponent(exp[1]), url.searchParams.get('format') ?? 'html');
        return send(req, res, 200, x.body, x.type, { 'content-disposition': `attachment; filename="${x.filename}"` });
      } catch (e) { return send(req, res, /executing/.test(e.message) ? 409 : 404, { error: e.message }); }
    }
    const m = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const stat = runStat(id);
      if (!stat) return send(req, res, 404, { error: 'run not found' });
      // results.json of a running run is rewritten every ~1.5 s: an ETag lets the viewer poll without re-downloading unchanged data
      const etag = `W/"${Math.round(stat.mtimeMs)}-${stat.size}"`;
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ...SECURITY, etag }); return res.end(); }
      return send(req, res, 200, fs.readFileSync(runFile(id)), 'application/json; charset=utf-8', { etag });
    }
    send(req, res, 404, { error: 'not found' });
  } catch (e) {
    send(req, res, 500, { error: e.message });
  }
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Try: npm run ui -- --port 4174` : e.message);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(`API run viewer: ${url}  (Ctrl+C to stop)`);
  warmSamples();   // the sample request/response of the APIs tab: index the newest runs in the background
  if (!values['no-open']) {
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {}); // best effort: failing to open a browser is not an error
  }
});
