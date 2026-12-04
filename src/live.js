// Live execution status. While a run executes it keeps two files in reports/<timestamp>/ up to date, so the viewer
// (or anything else) can follow the run on the fly:
//   live.json     tiny, written on every test start/finish and as a heartbeat: status, progress, current test, counts
//   results.json  the partial result so far, rewritten at most every second and at every API boundary (atomically)
// Reporting problems must never break a run: every write is best-effort.
import fs from 'node:fs';
import path from 'node:path';

export function writeJsonAtomic(file, data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    fs.writeFileSync(file, text); // e.g. a sync client holds the target: fall back to an in-place write
  }
}

const COUNT_KEY = { passed: 'passed', failed: 'failed', error: 'errors', skipped: 'skipped' };

export class LiveRun {
  /** snapshot(status) must return the partial/final result object {meta, summary, apis}. */
  constructor({ dir, id, startedAt, env, plan, snapshot }) {
    Object.assign(this, { dir, id, startedAt, env, plan, snapshot });
    this.status = 'running';
    this.done = 0;
    this.current = null;
    this.error = undefined;
    this.counts = { passed: 0, failed: 0, errors: 0, skipped: 0 };
    this.total = plan.reduce((n, a) => n + a.total, 0);
    this.lastFull = 0;
    this.timer = null;
  }

  begin() {
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* ignore */ }
    this.writeLive();
    this.writeFull();
    this.timer = setInterval(() => this.writeLive(), 5000); // heartbeat: a long test (polling, slow API) must not look stalled
    this.timer.unref?.();
  }

  apiStart() { this.writeFull(); }

  testStart(api, test, scenario) {
    // the scenario (positive | negative) of the running test lets the viewer show the right tab's progress while the run executes
    this.current = { api, test, ...(scenario ? { scenario } : {}), startedAt: new Date().toISOString() };
    this.writeLive();
  }

  /** A polling test asked again: the viewer shows "poll 12 / 100" so a long poll does not look like a hung run. Written at most every pollWriteMs (and by the heartbeat), not on every poll. */
  static pollWriteMs = 3000;
  testPoll(polls, max) {
    if (!this.current) return;
    this.current = { ...this.current, poll: { done: polls, max } };
    if (Date.now() - (this.lastLiveAt ?? 0) >= LiveRun.pollWriteMs) this.writeLive();
  }

  testDone(result) {
    this.done++;
    this.current = null;
    this.counts[COUNT_KEY[result.status] ?? 'failed']++;
    this.writeLive();
    if (Date.now() - this.lastFull > 1000) this.writeFull(); // partial results at most once a second (the viewer polls every second)
  }

  /** The run waits between two tests (control.json says pause): the heartbeat keeps going, so it is not mistaken for a dead run. */
  pause() { this.status = 'paused'; this.writeLive(); }

  resume() { this.status = 'running'; this.writeLive(); }

  /** Final result: written to results.json right away, before the reporter adds junit/html. status: finished | stopped (the user stopped it, or a critical test failed: result.meta.criticalStop). */
  finish(result, status = 'finished') {
    this.stop();
    this.status = status;
    this.criticalStop = result.meta?.criticalStop;   // the viewer tells "a critical step failed" from "stopped by the user"
    try { writeJsonAtomic(path.join(this.dir, 'results.json'), result); } catch { /* ignore */ }
    this.writeLive();
  }

  abort(err) {
    this.stop();
    this.status = 'aborted';
    this.error = err?.message ?? String(err);
    this.writeFull('aborted');
    this.writeLive();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.current = null;
  }

  liveData() {
    return {
      id: this.id, status: this.status, pid: process.pid, env: this.env, startedAt: this.startedAt, updatedAt: new Date().toISOString(),
      progress: { done: this.done, total: this.total }, current: this.current, counts: { ...this.counts }, plan: this.plan,
      ...(this.error ? { error: this.error } : {}),
      ...(this.criticalStop ? { criticalStop: this.criticalStop } : {}),
    };
  }

  writeLive() {
    this.lastLiveAt = Date.now();
    try { writeJsonAtomic(path.join(this.dir, 'live.json'), this.liveData()); } catch { /* ignore */ }
  }

  writeFull(status = 'running') {
    this.lastFull = Date.now();
    try { writeJsonAtomic(path.join(this.dir, 'results.json'), this.snapshot(status)); } catch { /* ignore */ }
  }
}
