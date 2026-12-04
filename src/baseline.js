// Performance warnings: a test that PASSES but took clearly longer than the last time it passed in the same environment is marked `perf` in the results.
// It is a WARNING, never a failure (the status stays "passed", the run stays green).
//
// The last passing duration of every test is kept in reports/baseline.json ({ <env>: { "<api>::<test>": { ms, runId, at } } }), written when a run ends and
// rebuilt from the saved runs when the file does not exist yet. Settings (config.settings.performance), defaults:
//   enabled: true | slowerPercent: 50 (more than 50% slower) | minDeltaMs: 2000 (and at least 2 seconds slower: a 200 ms call that takes 400 ms is noise)
import fs from 'node:fs';
import path from 'node:path';
import { REPORTS_DIR } from './paths.js';
import { writeJsonAtomic } from './live.js';
import { readLive, readRun } from './runs.js';

export const BASELINE_FILE = path.join(REPORTS_DIR, 'baseline.json');
export const PERF_DEFAULTS = { enabled: true, slowerPercent: 50, minDeltaMs: 2000 };
export const perfSettings = (settings = {}) => ({ ...PERF_DEFAULTS, ...(settings.performance ?? {}) });
export const baselineKey = (apiName, testName) => `${apiName}::${testName}`;

/** The test passed and really ran: only such a duration says something about the speed of the API. */
const measured = (t) => t.status === 'passed' && Number.isFinite(t.durationMs) && t.durationMs > 0 && !t.reason;

/** Writes the whole file; the reports folder is created when the very first run is the one that needs it. Best effort: a baseline is a convenience. */
function write(all) {
  try { fs.mkdirSync(REPORTS_DIR, { recursive: true }); writeJsonAtomic(BASELINE_FILE, all); } catch { /* ignore */ }
}

function readFile() {
  try { const j = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

/**
 * The environment and the status of a saved run WITHOUT parsing its results.json: a full run's file is tens of MB (every request and answer), live.json is tiny and
 * carries both. Only a run without a live.json (an old one) is read in full.
 */
function headOf(id) {
  const live = readLive(id);
  if (live?.env && live.status) return { env: live.env, status: live.status };
  const run = readRun(id);
  return run ? { env: run.meta?.env, status: run.meta?.status ?? 'finished' } : null;
}

/**
 * The baselines of the saved runs of one environment, oldest first so that the newest passing result of a test wins. Only the runs OF THIS ENVIRONMENT are opened in
 * full: the first run in a new environment used to parse every saved run of every environment (13 s for 2.3 GB of reports), which is longer than the 15 seconds the
 * viewer waits for a run to start, so the New run panel kept spinning.
 */
export function rebuildBaseline(env) {
  const map = {};
  if (!fs.existsSync(REPORTS_DIR)) return map;
  const ids = fs.readdirSync(REPORTS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'latest' && !e.name.startsWith('_')).map((e) => e.name).sort();   // timestamp names: oldest first
  for (const id of ids) {
    const head = headOf(id);
    if (head?.env !== env || !['finished', 'stopped'].includes(head.status)) continue;
    const run = readRun(id);
    for (const a of run?.apis ?? []) for (const t of a.tests ?? []) if (measured(t)) map[baselineKey(a.name, t.name)] = { ms: t.durationMs, runId: id, at: run.meta?.startedAt };
  }
  return map;
}

/** Map(key -> { ms, runId, at }) of one environment; built from the saved runs (and kept) when no baseline exists yet. */
export function loadBaseline(env) {
  let all = readFile();
  if (!all[env]) { all = { ...all, [env]: rebuildBaseline(env) }; write(all); }
  return new Map(Object.entries(all[env]));
}

/** null, or how much slower this duration is than the baseline: { previousMs, ms, deltaMs, percent, previousRunId }. */
export function slowerThanBefore(previous, ms, cfg = PERF_DEFAULTS) {
  if (!cfg.enabled || !previous || !Number.isFinite(ms) || !(previous.ms > 0)) return null;
  const deltaMs = ms - previous.ms;
  if (deltaMs < cfg.minDeltaMs || ms <= previous.ms * (1 + cfg.slowerPercent / 100)) return null;
  return { previousMs: previous.ms, ms, deltaMs, percent: Math.round((deltaMs / previous.ms) * 100), previousRunId: previous.runId };
}

/**
 * Runs were deleted: a baseline entry that came from one of them is replaced by the newest passing duration of a run that is left, or dropped when there is
 * none (a deleted run must not keep deciding what "slower than before" means).
 */
export function forgetRuns(deleted) {
  try {
    const gone = new Set(deleted), all = readFile();
    let changed = false;
    for (const [env, map] of Object.entries(all)) {
      const affected = Object.keys(map ?? {}).filter((k) => gone.has(map[k]?.runId));
      if (!affected.length) continue;
      const left = rebuildBaseline(env);
      for (const k of affected) { if (left[k]) map[k] = left[k]; else delete map[k]; }
      changed = true;
    }
    if (changed) write(all);
  } catch { /* a convenience: never fail a deletion for it */ }
}

/** Keeps the durations of the tests that passed in this run (merged with the file: a run of one group does not forget the other's). */
export function saveBaseline(env, apiResults, runId, at) {
  try {
    const all = readFile();
    const map = { ...(all[env] ?? {}) };
    for (const a of apiResults) for (const t of a.tests ?? []) if (measured(t)) map[baselineKey(a.name, t.name)] = { ms: t.durationMs, runId, at };
    write({ ...all, [env]: map });
  } catch { /* the baseline is a convenience: never fail a run for it */ }
}
