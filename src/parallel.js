// Several API groups side by side from a terminal: one `cli.js run --group <tag>` process per group, started at the same moment.
// Every group is a run of its own (its own folder under reports/, its own variables, its own result), exactly like a run started from the viewer;
// the output lines of the processes are interleaved, each marked with the name of its group.
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { ROOT, REPORTS_DIR } from './paths.js';
import { allocateRunId } from './runs.js';

/**
 * groups: [{ tag, name }]. passthrough: cli flags handed to every run (--env, --scenario, ...). name: a prefix for the run names (each run also gets its group name).
 * Resolves [{ group, id, code }] once every process has ended (code 0 = green, 1 = failures, 2 = the run could not run).
 */
export function runGroupsInParallel(groups, { passthrough = [], name, onLine = (line) => console.log(line) } = {}) {
  return Promise.all(groups.map((group) => new Promise((resolve) => {
    const id = allocateRunId();                     // reserved here, one after the other: no two groups ever share a folder
    const dir = path.join(REPORTS_DIR, id);
    const args = [path.join(ROOT, 'src', 'cli.js'), 'run', '--group', group.tag, '--out', dir, ...passthrough, ...(name ? ['--name', `${name} · ${group.name}`] : [])];
    const child = spawn(process.execPath, args, { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const prefix = `[${group.name}] `;
    for (const stream of [child.stdout, child.stderr]) readline.createInterface({ input: stream }).on('line', (line) => onLine(prefix + line));
    child.on('error', (e) => { onLine(`${prefix}could not start: ${e.message}`); resolve({ group, id, code: 2 }); });
    child.on('close', (code) => resolve({ group, id, code: code ?? 2 }));
  })));
}
