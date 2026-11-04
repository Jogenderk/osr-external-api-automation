// Run history: every run is a folder reports/<timestamp>/ holding results.json, junit.xml, report.html, run.json (its name) and, while it executes, live.json (+ control.json to pause/stop it).
import fs from 'node:fs';
import path from 'node:path';
import { REPORTS_DIR } from './paths.js';
import { readRunInfo, writeRunInfo, cleanRunName, suggestRunName } from './names.js';

export const RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
const TIMESTAMP_DIR = /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/; // only folders the engine itself created are ever pruned
const STALE_MS = 60_000; // a running run that has not written its heartbeat for this long is reported as "interrupted"

const metaCache = new Map(); // run id -> { mtimeMs, meta }

export const runFile = (id) => path.join(REPORTS_DIR, id, 'results.json');
export const liveFile = (id) => path.join(REPORTS_DIR, id, 'live.json');

/** Raw size/mtime of results.json (used for ETags); null when the run does not exist. */
export function runStat(id) {
  if (!RUN_ID_RE.test(id)) return null;
  try { const s = fs.statSync(runFile(id)); return { mtimeMs: s.mtimeMs, size: s.size }; } catch { return null; }
}

/** live.json of a run with the effective status ("running" turns into "interrupted" when the heartbeat stopped); null if none. */
export function readLive(id) {
  if (!RUN_ID_RE.test(id)) return null;
  let live;
  try { live = JSON.parse(fs.readFileSync(liveFile(id), 'utf8')); } catch { return null; }
  if (['running', 'paused'].includes(live.status) && Date.now() - Date.parse(live.updatedAt) > STALE_MS) live.status = 'interrupted';
  return live;
}

function summarize(id) {
  const file = runFile(id);
  const { mtimeMs } = fs.statSync(file);
  const hit = metaCache.get(id);
  let meta = hit?.mtimeMs === mtimeMs ? hit.meta : null;
  if (!meta) {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    meta = { id, startedAt: r.meta.startedAt, env: r.meta.env, durationMs: r.meta.durationMs, filters: r.meta.filters, summary: r.summary, status: r.meta.status ?? 'finished' };
    metaCache.set(id, { mtimeMs, meta });
  }
  // the name the user (or the engine) gave the run; runs from before names existed get the suggestion for what they ran
  const info = readRunInfo(path.join(REPORTS_DIR, id));
  const named = {
    ...meta, name: info?.name ?? suggestRunName({ apis: meta.filters?.apis ?? [], scenario: meta.filters?.scenario, env: meta.env, at: new Date(meta.startedAt) }),
    nameAuto: info ? Boolean(info.auto) : true,
  };
  const live = readLive(id); // tiny and always fresh: overrides the (throttled) partial results while the run executes
  if (!live) return named;
  const finished = live.status === 'finished';
  return {
    ...named, status: finished ? 'finished' : live.status,
    ...(finished ? {} : { progress: live.progress, current: live.current, counts: live.counts, updatedAt: live.updatedAt, ...(live.error ? { error: live.error } : {}) }),
  };
}

/** All runs, newest first (including runs that are executing right now). Unreadable or half-written runs are skipped. */
export function listRuns() {
  if (!fs.existsSync(REPORTS_DIR)) return [];
  const runs = [];
  for (const e of fs.readdirSync(REPORTS_DIR, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === 'latest' || e.name.startsWith('_')) continue;
    if (!fs.existsSync(runFile(e.name))) continue;
    try { runs.push(summarize(e.name)); } catch { /* skip */ }
  }
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Parsed results.json of a run; `id` may be "latest". Returns null when it does not exist or is mid-write. */
export function readRun(id = 'latest') {
  if (!RUN_ID_RE.test(id) || !fs.existsSync(runFile(id))) return null;
  try { return JSON.parse(fs.readFileSync(runFile(id), 'utf8')); } catch { return null; }
}

/** Keeps the newest `keep` run folders and deletes the rest (never a run that is still executing). Returns the ids deleted. */
export function pruneRuns(keep) {
  if (!Number.isInteger(keep) || keep < 1 || !fs.existsSync(REPORTS_DIR)) return [];
  const ids = fs.readdirSync(REPORTS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && TIMESTAMP_DIR.test(e.name)).map((e) => e.name).sort().reverse();
  const doomed = ids.slice(keep).filter((id) => !['running', 'paused'].includes(readLive(id)?.status));
  for (const id of doomed) fs.rmSync(path.join(REPORTS_DIR, id), { recursive: true, force: true });
  return doomed;
}

/** Changes the name of a run (finished or executing). Returns the stored name. */
export function renameRun(id, name) {
  if (!RUN_ID_RE.test(id) || !fs.existsSync(runFile(id))) throw new Error('run not found');
  const clean = cleanRunName(name);
  writeRunInfo(path.join(REPORTS_DIR, id), { name: clean, auto: false });
  return clean;
}
