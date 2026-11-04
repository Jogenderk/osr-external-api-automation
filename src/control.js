// Pause / resume / stop of a run that is executing. The controller (the viewer, `cli.js control`, MCP) writes
// reports/<run>/control.json; the runner reads it before every test, so it works for ANY run, however it was started.
// A request that is already on the wire is never cut: pause and stop take effect between tests (and inside a poll loop).
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './live.js';

export const COMMANDS = ['pause', 'resume', 'stop'];
export const controlFile = (dir) => path.join(dir, 'control.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function writeControl(dir, command) {
  if (!COMMANDS.includes(command)) throw new Error(`Unknown command "${command}". Use: ${COMMANDS.join(', ')}`);
  writeJsonAtomic(controlFile(dir), { command, at: new Date().toISOString() });
}

/** The state a run should be in: run | pause | stop (a missing or unreadable file means run). */
export function readControl(dir) {
  try {
    const c = JSON.parse(fs.readFileSync(controlFile(dir), 'utf8')).command;
    return c === 'pause' ? 'pause' : c === 'stop' ? 'stop' : 'run';
  } catch { return 'run'; }
}

export class RunControl {
  constructor(dir) {
    this.dir = dir;
    this.state = 'run';
    this.readAt = 0;
    try { fs.rmSync(controlFile(dir), { force: true }); } catch { /* a stale command of an earlier run in the same folder must not apply */ }
  }

  /** run | pause | stop, read from disk at most every 200 ms. */
  read() {
    if (Date.now() - this.readAt > 200) { this.state = readControl(this.dir); this.readAt = Date.now(); }
    return this.state;
  }

  get stopped() { return this.read() === 'stop'; }

  /** Call before every test. Waits while paused (calling onPause once and onResume after) and resolves 'run' or 'stop'. */
  async gate({ onPause, onResume } = {}) {
    if (this.read() !== 'pause') return this.state === 'stop' ? 'stop' : 'run';
    onPause?.();
    while (this.read() === 'pause') await sleep(250);
    if (this.state === 'run') onResume?.();
    return this.state === 'stop' ? 'stop' : 'run';
  }
}
