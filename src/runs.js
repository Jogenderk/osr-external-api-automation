// Run history: every run is a folder reports/<timestamp>/ holding results.json, junit.xml, report.html, run.json (its name) and, while it executes, live.json (+ control.json to pause/stop it).
import fs from 'node:fs';
import path from 'node:path';
import { REPORTS_DIR } from './paths.js';
import { readRunInfo, writeRunInfo, cleanRunName, suggestRunName } from './names.js';
import { loadConfig } from './store.js';
import { cmEnabledOf } from './environments.js';

export const RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
const TIMESTAMP_DIR = /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/; // only folders the engine itself created are ever pruned
const STALE_MS = 60_000; // a running run that has not written its heartbeat for this long is reported as "interrupted"

const metaCache = new Map(); // run id -> { mtimeMs, meta }

export const runFile = (id) => path.join(REPORTS_DIR, id, 'results.json');
export const liveFile = (id) => path.join(REPORTS_DIR, id, 'live.json');

/**
 * Reserves a new run folder and returns its id (the folder name, a timestamp). Two runs started in the same millisecond - the groups of a parallel
 * start - get different ids: the folder is created exclusively, and the next millisecond is tried when the name is taken.
 */
export function allocateRunId(at = new Date()) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  for (let t = at.getTime(); ; t++) {
    const id = new Date(t).toISOString().replace(/[:.]/g, '-');
    try { fs.mkdirSync(path.join(REPORTS_DIR, id)); return id; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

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

/**
 * CM On / Off of the run's environment: what the run recorded (meta.cmEnabled, written since 2026-12-08), else the CURRENT setting of that environment in
 * config/config.json (older runs did not record it; `cmFromConfig` says so, the viewer words its tooltip accordingly). null when the environment is gone or does not say.
 */
function cmOf(meta, config) {
  if (typeof meta.cmEnabled === 'boolean') return { cmEnabled: meta.cmEnabled };
  const now = cmEnabledOf(config?.environments?.[meta.env]);
  return now === null ? { cmEnabled: null } : { cmEnabled: now, cmFromConfig: true };
}

function summarize(id, config) {
  const file = runFile(id);
  const { mtimeMs } = fs.statSync(file);
  const hit = metaCache.get(id);
  let meta = hit?.mtimeMs === mtimeMs ? hit.meta : null;
  if (!meta) {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    // groups = the API groups the run touches (config.groups tags): two runs may execute at the same time only when they share none; absent in older runs.
    // assertions = { set, release, source }: the expectations that judged the run (src/assertion-sets.js); absent in runs from before the choice existed (they used the normal ones, or emea's release)
    meta = { id, startedAt: r.meta.startedAt, env: r.meta.env, ...(typeof r.meta.cmEnabled === 'boolean' ? { cmEnabled: r.meta.cmEnabled } : {}), durationMs: r.meta.durationMs, filters: r.meta.filters, groups: r.meta.groups, ...(r.meta.assertions ? { assertions: r.meta.assertions } : {}), summary: r.summary, status: r.meta.status ?? 'finished', ...(r.meta.criticalStop ? { criticalStop: r.meta.criticalStop } : {}) };
    metaCache.set(id, { mtimeMs, meta });
  }
  // the name the user (or the engine) gave the run; runs from before names existed get the suggestion for what they ran
  const info = readRunInfo(path.join(REPORTS_DIR, id));
  const named = {
    ...meta, ...cmOf(meta, config), name: info?.name ?? suggestRunName({ apis: meta.filters?.apis ?? [], scenario: meta.filters?.scenario, versions: meta.filters?.versions, env: meta.env, at: new Date(meta.startedAt) }),
    nameAuto: info ? Boolean(info.auto) : true,
  };
  const live = readLive(id); // tiny and always fresh: overrides the (throttled) partial results while the run executes
  if (!live) return named;
  const finished = live.status === 'finished';
  return {
    ...named, status: finished ? 'finished' : live.status,
    ...(finished ? {} : { progress: live.progress, current: live.current, counts: live.counts, updatedAt: live.updatedAt, ...(live.error ? { error: live.error } : {}), ...(live.criticalStop ? { criticalStop: live.criticalStop } : {}) }),
  };
}

/** All runs, newest first (including runs that are executing right now). Unreadable or half-written runs are skipped. */
export function listRuns() {
  if (!fs.existsSync(REPORTS_DIR)) return [];
  const runs = [];
  let config = null;
  try { config = loadConfig(); } catch { /* no readable config: the runs that did not record CM On / Off just show none */ }
  for (const e of fs.readdirSync(REPORTS_DIR, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === 'latest' || e.name.startsWith('_')) continue;
    if (!fs.existsSync(runFile(e.name))) continue;
    try { runs.push(summarize(e.name, config)); } catch { /* skip */ }
  }
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Parsed results.json of a run; `id` may be "latest". Returns null when it does not exist or is mid-write. */
export function readRun(id = 'latest') {
  if (!RUN_ID_RE.test(id) || !fs.existsSync(runFile(id))) return null;
  try { return JSON.parse(fs.readFileSync(runFile(id), 'utf8')); } catch { return null; }
}

const processAlive = (pid) => {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }   // EPERM: it exists, we just may not signal it
};

/**
 * Why a run folder must NOT be deleted right now, or null when it can go: a run that executes (running / paused) is never deleted, and neither is
 * one whose heartbeat stopped but whose process is still alive (it would keep writing into a folder that is gone).
 */
export function busyReason(id) {
  const live = readLive(id);
  if (!live) return null;
  if (['running', 'paused'].includes(live.status)) return `it is ${live.status}: stop it first`;
  if (live.status === 'interrupted' && processAlive(live.pid)) return `its process (pid ${live.pid}) is still alive: end it first`;
  return null;
}

/** Keeps the newest `keep` run folders and deletes the rest (never a run that is still executing). Returns the ids deleted. */
export function pruneRuns(keep) {
  if (!Number.isInteger(keep) || keep < 1 || !fs.existsSync(REPORTS_DIR)) return [];
  const ids = fs.readdirSync(REPORTS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && TIMESTAMP_DIR.test(e.name)).map((e) => e.name).sort().reverse();
  const doomed = ids.slice(keep).filter((id) => !busyReason(id));
  for (const id of doomed) fs.rmSync(path.join(REPORTS_DIR, id), { recursive: true, force: true });
  return doomed;
}

export const MAX_DELETE = 500;
const MIRRORED = ['results.json', 'junit.xml', 'report.html'];

/** reports/latest mirrors the newest finished run: when that run is deleted it must not keep showing its data - it shows the newest run that is left. */
function refreshLatest(deleted) {
  const latest = path.join(REPORTS_DIR, 'latest');
  let startedAt;
  try { startedAt = JSON.parse(fs.readFileSync(path.join(latest, 'results.json'), 'utf8')).meta?.startedAt; } catch { return; }
  if (!startedAt || !deleted.has(String(startedAt).replace(/[:.]/g, '-'))) return;
  const next = fs.readdirSync(REPORTS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && TIMESTAMP_DIR.test(e.name)).map((e) => e.name).sort().reverse()
    .find((id) => !['running', 'paused'].includes(readLive(id)?.status) && MIRRORED.every((f) => fs.existsSync(path.join(REPORTS_DIR, id, f))));
  try {
    if (!next) return void fs.rmSync(latest, { recursive: true, force: true });
    for (const f of MIRRORED) {
      const tmp = path.join(latest, `${f}.${process.pid}.tmp`);
      fs.copyFileSync(path.join(REPORTS_DIR, next, f), tmp);
      fs.renameSync(tmp, path.join(latest, f));
    }
  } catch { /* the mirror is a convenience: the run folders are the record */ }
}

/**
 * Deletes saved runs on the user's request. Only folders the engine itself created (timestamp names) that hold a saved run are touched; a run that is
 * executing is refused. Returns { deleted: [ids], skipped: [{ id, reason }] } - one bad id never stops the others.
 */
export function deleteRuns(ids) {
  const deleted = [], skipped = [];
  for (const id of [...new Set(ids)]) {
    if (typeof id !== 'string' || !TIMESTAMP_DIR.test(id)) { skipped.push({ id: String(id).slice(0, 60), reason: 'not a run of the suite' }); continue; }
    if (!fs.existsSync(runFile(id))) { skipped.push({ id, reason: 'no such run (already deleted?)' }); continue; }
    const busy = busyReason(id);
    if (busy) { skipped.push({ id, reason: busy }); continue; }
    try { fs.rmSync(path.join(REPORTS_DIR, id), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); metaCache.delete(id); deleted.push(id); }
    catch (e) { skipped.push({ id, reason: `could not delete it: ${e.message}` }); }
  }
  if (deleted.length) refreshLatest(new Set(deleted));
  return { deleted, skipped };
}

/** Changes the name of a run (finished or executing). Returns the stored name. */
export function renameRun(id, name) {
  if (!RUN_ID_RE.test(id) || !fs.existsSync(runFile(id))) throw new Error('run not found');
  const clean = cleanRunName(name);
  writeRunInfo(path.join(REPORTS_DIR, id), { name: clean, auto: false });
  return clean;
}
