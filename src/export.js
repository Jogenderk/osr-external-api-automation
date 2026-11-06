// Export of a finished run for sharing.
//  - html: ONE self-contained file = the run viewer (ui/index.html) with the run's results.json embedded. It looks and behaves exactly
//          like the viewer on screen (scenarios, filters, search, request/response details, root causes) and needs no server.
//  - csv:  one row per test for Excel (status, request, HTTP status, failed checks, root cause, bodies).
// results.json is already redacted (tokens/secrets are masked as ***), so the export contains nothing the report did not.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.js';
import { listRuns, runFile, RUN_ID_RE } from './runs.js';

const INDEX = path.join(ROOT, 'ui', 'index.html');
const EXPORT_DIR = path.join(ROOT, 'exports');
export const FORMATS = ['html', 'csv'];

/** "latest"/empty = the newest run that is not executing; otherwise the run folder name. */
export function resolveRunId(id) {
  if (id && id !== 'latest') return id;
  const runs = listRuns();
  const done = runs.find((r) => r.status === 'finished') ?? runs[0];
  if (!done) throw new Error('No runs yet. Run: npm test');
  return done.id;
}

export function loadRunForExport(idArg) {
  const id = resolveRunId(idArg);
  if (!RUN_ID_RE.test(id) || !fs.existsSync(runFile(id))) throw new Error(`Run "${id}" not found. List runs with: node src/cli.js runs`);
  const entry = listRuns().find((r) => r.id === id);
  if (entry?.status === 'running') throw new Error(`Run ${id} is still executing: export it when it has finished.`);
  return { id, entry, run: JSON.parse(fs.readFileSync(runFile(id), 'utf8')) };
}

/** JSON that is safe inside <script type="application/json">: no "</script>", no "<!--", no line separators. */
const LINE_SEP = new RegExp('[' + String.fromCharCode(0x2028) + String.fromCharCode(0x2029) + ']', 'g');
const BACKSLASH = String.fromCharCode(92); // built from its char code: no escape sequence to get mangled
const forScript = (value) => JSON.stringify(value).replace(/</g, `${BACKSLASH}u003c`).replace(LINE_SEP, (c) => `${BACKSLASH}u${c.charCodeAt(0).toString(16)}`);
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The browser side of the export: the viewer asks the server for /api/..., this answers from the embedded data. */
const SHIM = `(() => {
  var X = JSON.parse(document.getElementById('osr-export-data').textContent);
  window.__OSR_EXPORT__ = { runId: X.entry.id, exportedAt: X.exportedAt, run: X.run };
  var reply = function (body, status, headers) {
    return new Response(JSON.stringify(body), { status: status || 200, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}) });
  };
  var runPath = '/api/runs/' + encodeURIComponent(X.entry.id);
  window.fetch = function (url) {
    var p = String(url).split('?')[0];
    if (p === '/api/runs') return Promise.resolve(reply([X.entry]));
    if (p === runPath) return Promise.resolve(reply(X.run, 200, { etag: 'W/"export"' }));
    if (p === '/api/info') return Promise.resolve(reply({ app: 'api-run-viewer', version: 3, features: ['live', 'etag'], srcChanged: false }));
    return Promise.resolve(reply({ error: 'not available in an exported report' }, 404));
  };
})();`;

export function toStandaloneHtml({ id, entry, run }) {
  let html = fs.readFileSync(INDEX, 'utf8');
  const marker = '<script>\n(() => {\n\'use strict\';';
  const at = html.indexOf(marker);
  if (at < 0) throw new Error('ui/index.html has an unexpected structure: the application script was not found.');
  const when = new Date(entry?.startedAt ?? run.meta.startedAt).toISOString().replace('T', ' ').slice(0, 16);
  const data = { entry: { ...(entry ?? {}), id, status: 'finished' }, run, exportedAt: new Date().toISOString() };
  html = html.slice(0, at)
    + `<script id="osr-export-data" type="application/json">${forScript(data)}</script>\n<script>${SHIM}</script>\n`
    + html.slice(at);
  const label = entry?.name ? escHtml(entry.name) : `${escHtml(when)} UTC (${escHtml(run.meta.env)})`; // the run's name (suggested or chosen by the user)
  return html.replace('<title>API Run Viewer</title>', `<title>API Run Report ${label}</title>`);
}

// ---- CSV ----
const BOM = '﻿'; // Excel needs it to read UTF-8 (accents, symbols in account names)
const CELL_LIMIT = 32000; // Excel truncates a cell at 32 767 characters
function cell(value) {
  let s = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  if (s.length > CELL_LIMIT) s = `${s.slice(0, CELL_LIMIT)} ...[truncated, see the HTML export]`;
  if (/^[=+@\t\r]/.test(s)) s = `'${s}`; // a spreadsheet must never evaluate content of an API response as a formula
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(run) {
  const head = ['API', 'Step', 'Scenario', 'Test', 'Status', 'Method', 'URL', 'HTTP status', 'Duration ms', 'Slow (warning)', 'Failed checks', 'Error', 'Root cause (issue)', 'Skip reason', 'Request body', 'Response body'];
  const rows = [head];
  for (const api of run.apis) {
    api.tests.forEach((t, i) => rows.push([
      api.name, i + 1, t.scenario, t.name, t.status, t.request?.method, t.request?.url, t.response?.status, t.durationMs,
      [t.perf ? `${t.perf.ms} ms against ${t.perf.previousMs} ms (+${t.perf.percent}%)` : '', t.overLimit ? `${t.overLimit.ms} ms, over its limit of ${t.overLimit.limitMs} ms` : ''].filter(Boolean).join('; '),
      (t.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.desc} (${a.message})`).join('; '),
      t.error, t.issue, t.reason, t.request?.body, t.response?.body,
    ]));
  }
  return BOM + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** Writes the export file(s). `out`: a file path (one format) or a directory (default: exports/). Returns [{ format, file, bytes }]. */
export function exportRun({ run: runArg, format = 'html', out } = {}) {
  const formats = format === 'all' ? FORMATS : [format];
  for (const f of formats) if (!FORMATS.includes(f)) throw new Error(`Unknown format "${f}". Use: ${FORMATS.join(', ')} or all`);
  const loaded = loadRunForExport(runArg);
  const asFile = out && /\.(html|csv)$/i.test(out) ? path.resolve(out) : null;
  if (asFile && formats.length > 1) throw new Error('--out must be a folder when exporting several formats');
  const dir = asFile ? path.dirname(asFile) : path.resolve(out ?? EXPORT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  return formats.map((f) => {
    const file = asFile ?? path.join(dir, `OSR-API-run-${loaded.id}.${f}`);
    const content = f === 'html' ? toStandaloneHtml(loaded) : toCsv(loaded.run);
    fs.writeFileSync(file, content);
    return { format: f, file, bytes: Buffer.byteLength(content) };
  });
}

/** In-memory export for the viewer's download links. */
export function exportContent(id, format) {
  if (!FORMATS.includes(format)) throw new Error(`Unknown format "${format}"`);
  const loaded = loadRunForExport(id);
  return {
    id: loaded.id,
    type: format === 'html' ? 'text/html; charset=utf-8' : 'text/csv; charset=utf-8',
    filename: `OSR-API-run-${loaded.id}.${format}`,
    body: format === 'html' ? toStandaloneHtml(loaded) : toCsv(loaded.run),
  };
}
