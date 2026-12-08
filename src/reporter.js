import fs from 'node:fs';
import path from 'node:path';
import { REPORTS_DIR } from './paths.js';
import { pruneRuns } from './runs.js';
import { cmText } from './environments.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const failedChecks = (t) => (t.assertions ?? []).filter((a) => !a.pass);

export function toJUnit(result) {
  const s = result.summary;
  const suites = result.apis.map((api) => {
    const tests = api.tests;
    const cases = tests.map((t) => {
      let inner = '';
      if (t.status === 'failed') {
        const msg = [...(t.issue ? [`issue: ${t.issue}`] : []), ...failedChecks(t).map((a) => `${a.desc}: ${a.message}`)].join('\n');
        inner = `<failure message="${esc(msg.split('\n').at(-1))}">${esc(msg)}</failure>`;
      } else if (t.status === 'error') inner = `<error message="${esc(t.error)}">${esc(t.error)}</error>`;
      else if (t.status === 'skipped') inner = `<skipped message="${esc(t.reason)}"/>`;
      return `    <testcase classname="${esc(api.name)}" name="${esc(t.name)}" time="${(t.durationMs / 1000).toFixed(3)}">${inner}</testcase>`;
    });
    const fails = tests.filter((t) => t.status === 'failed').length;
    const errs = tests.filter((t) => t.status === 'error').length + (api.setupError ? 1 : 0);
    const setup = api.setupError ? `\n    <testcase classname="${esc(api.name)}" name="setup"><error message="${esc(api.setupError)}"/></testcase>` : '';
    return `  <testsuite name="${esc(api.name)}" tests="${tests.length + (api.setupError ? 1 : 0)}" failures="${fails}" errors="${errs}" skipped="${tests.filter((t) => t.status === 'skipped').length}">\n${cases.join('\n')}${setup}\n  </testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="API Automation (${esc(result.meta.env)})" tests="${s.total}" failures="${s.failed}" errors="${s.errors + s.setupErrors}">\n${suites.join('\n')}\n</testsuites>\n`;
}

/** Static single-file report (the interactive viewer is `npm run ui`). */
export function toHtml(result) {
  const { summary: s, meta } = result;
  const badge = (st) => `<span class="b ${st}">${st}</span>`;
  const rows = result.apis.map((api) => {
    const setup = api.setupError ? `<div class="err">Setup error: ${esc(api.setupError)}</div>` : '';
    const tests = api.tests.map((t) => `
      <details class="t ${t.status}"><summary>${badge(t.status)} ${esc(t.name)} <small>${esc(t.scenario)} · ${t.durationMs}ms${t.response ? ` · HTTP ${t.response.status}` : ''}</small></summary>
        ${t.issue ? `<div class="note">Issue: ${esc(t.issue)}</div>` : ''}
        ${t.error ? `<div class="err">${esc(t.error)}</div>` : ''}
        ${t.reason ? `<div>Skipped: ${esc(t.reason)}</div>` : ''}
        ${(t.assertions ?? []).map((a) => `<div class="a ${a.pass ? 'ok' : 'bad'}">${a.pass ? '✔' : '✘'} ${esc(a.desc)}${a.pass ? '' : ` — ${esc(a.message)}`}</div>`).join('')}
        ${t.request ? `<pre>${esc(t.request.method)} ${esc(t.request.url)}\n${esc(JSON.stringify(t.request.body ?? '', null, 2))}</pre>` : ''}
        ${t.response ? `<pre>${esc(JSON.stringify(t.response.body, null, 2)).slice(0, 4000)}</pre>` : ''}
      </details>`).join('');
    return `<section><h2>${esc(api.name)} <small>${esc(api.file)}</small></h2>${setup}${tests}</section>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>API Automation Report</title><style>
  body{font:14px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:1000px;padding:0 1rem;color:#1f2328}
  .sum{display:flex;gap:1rem;margin:1rem 0;flex-wrap:wrap}.sum div{padding:.6rem 1rem;border-radius:8px;background:#f3f4f6}
  .b{padding:1px 8px;border-radius:10px;font-size:12px;color:#fff}
  .b.passed{background:#1a7f37}.b.failed,.b.error{background:#cf222e}.b.skipped{background:#6e7781}
  details{border:1px solid #d0d7de;border-radius:6px;margin:.4rem 0;padding:.4rem .8rem}summary{cursor:pointer}
  .cm{padding:1px 8px;border-radius:10px;font-size:12px;font-weight:600}.cm.on{background:#eeebfe;color:#5a45e4}.cm.off{background:#eaeef2;color:#57606a}
  .a.ok{color:#1a7f37}.a.bad,.err{color:#cf222e}.note{color:#9a6700}pre{background:#f6f8fa;padding:.6rem;overflow:auto;border-radius:6px}small{color:#6e7781;font-weight:normal}
  </style></head><body>
  <h1>API Automation Report</h1>
  <div>Environment: <b>${esc(meta.env)}</b>${cmText(meta.cmEnabled) ? ` <span class="cm ${meta.cmEnabled ? 'on' : 'off'}" title="${meta.cmEnabled ? 'Client-manager tenant: X-Lonestar-Cmid is sent and the CM cases run' : 'Not a client-manager tenant: no X-Lonestar-Cmid header, no CM cases'}">${meta.cmEnabled ? '👥' : '🚫'} ${cmText(meta.cmEnabled)}</span>` : ''} · ${esc(meta.startedAt)} · ${meta.durationMs}ms</div>
  ${meta.criticalStop ? `<p class="err"><b>Run stopped: a critical step failed.</b> ${esc(meta.criticalStop.api)} › ${esc(meta.criticalStop.test)}: ${esc(meta.criticalStop.why)}<br>${esc(meta.criticalStop.reason)} ${meta.criticalStop.notRun} planned test(s) were not run; the result is a failure.</p>` : ''}
  <div class="sum"><div>Total <b>${s.total}</b></div><div>Passed <b style="color:#1a7f37">${s.passed}</b></div>
  <div>Failed <b style="color:#cf222e">${s.failed}</b></div><div>Errors <b style="color:#cf222e">${s.errors}</b></div><div>Skipped <b>${s.skipped}</b></div></div>
  ${rows}</body></html>`;
}

/**
 * Writes results.json, junit.xml and report.html to reports/<timestamp>/ and mirrors them to reports/latest/.
 * Runs of different groups can finish at the same moment: `latest` is written file by file through a temporary name (so a reader never sees half a file)
 * and the run that finishes last wins; a mirror that cannot be written never fails the run, the run's own folder is the record.
 */
export function writeReports(result, outDir, { keep } = {}) {
  const stamp = result.meta.startedAt.replace(/[:.]/g, '-');
  const dir = outDir ?? path.join(REPORTS_DIR, stamp);
  const files = { 'results.json': JSON.stringify(result, null, 2), 'junit.xml': toJUnit(result), 'report.html': toHtml(result) };
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const latest = path.join(REPORTS_DIR, 'latest');
  try {
    fs.mkdirSync(latest, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const tmp = path.join(latest, `${name}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, path.join(latest, name));
    }
  } catch { /* another run is writing the mirror right now: the next one to finish replaces it */ }
  const pruned = !outDir && keep ? pruneRuns(keep) : [];
  return { dir, html: path.join(dir, 'report.html'), json: path.join(dir, 'results.json'), junit: path.join(dir, 'junit.xml'), pruned };
}

/** One summary line followed by one line per failure / error (with the documented root cause, when the test has one). */
export function summaryText(result) {
  const s = result.summary;
  const lines = [`Env: ${result.meta.env}${cmText(result.meta.cmEnabled) ? ` (${cmText(result.meta.cmEnabled)})` : ''} | APIs: ${s.apis} | Tests: ${s.total} | Passed: ${s.passed} | Failed: ${s.failed} | Errors: ${s.errors} | Skipped: ${s.skipped}`];
  const cs = result.meta.criticalStop;
  if (cs) lines.push(`RUN STOPPED - critical step failed [${cs.api}] ${cs.test}: ${cs.why} | ${cs.reason} | ${cs.notRun} planned test(s) were not run`);
  for (const api of result.apis) {
    if (api.setupError) lines.push(`SETUP ERROR [${api.name}]: ${api.setupError}`);
    for (const t of api.tests) {
      if (t.status === 'failed') lines.push(`FAIL [${api.name}] ${t.name}: ${failedChecks(t).map((a) => `${a.desc} (${a.message})`).join('; ')}${t.issue ? ` | issue: ${t.issue}` : ''}`);
      if (t.status === 'error') lines.push(`ERROR [${api.name}] ${t.name}: ${t.error}`);
    }
  }
  return lines.join('\n');
}
