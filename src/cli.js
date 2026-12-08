#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runSuite, isGreen, planRun } from './runner.js';
import { writeReports } from './reporter.js';
import { cmEnabledOf, cmText } from './environments.js';
import { loadApis, loadConfig, loadEnvFile, findApi } from './store.js';
import { deriveLowerTests, coveredVersions, withoutCopies } from './derive.js';
import { configuredGroups, resolveGroup } from './groups.js';
import { runGroupsInParallel } from './parallel.js';
import { lintSuite } from './validate.js';
import { listRuns, readRun, pruneRuns } from './runs.js';
import { writeControl, COMMANDS } from './control.js';
import { REPORTS_DIR, APIS_DIR } from './paths.js';
import { collectIssues, issuesMarkdown } from './issues.js';
import { exportRun } from './export.js';
import { rebuildBaseline, BASELINE_FILE } from './baseline.js';
import { writeJsonAtomic } from './live.js';

const USAGE = `Usage: node src/cli.js <command> [options]

Commands:
  run        Run the suite (default)
  list       List APIs and their tests
  validate   Check every definition without calling anything (structure + cross-file lint)
  runs       List previous runs
  summary    Show a run's result: every failure and error with its documented root cause  (--run <id|latest>)
  issues     API issues register: tests grouped by documented root cause                   (--md for Markdown, --out <file> to write it)
  control    Pause, resume or stop a run that is executing (any run, also one started elsewhere)  (control pause|resume|stop [--run <id>], default: the running one)
  export     Export a finished run to share it: ONE html file = the viewer with all the data (opens anywhere), and/or a CSV for Excel
                                                                                           (--run <id|latest>, --format html|csv|all, --out <file|folder>; default folder exports/)
  prune      Delete old run folders, keeping the newest N                                  (--keep <n>)
  lower-versions  Copy the tests that are safe to repeat to every LOWER version of their API call, as real tests right after their source (--api <name|file> ..., --dry-run, --remove, --regenerate, --skip-covered; copies that already exist are kept, so adjusted expectations survive)
  baseline   Rebuild what 'slower than the previous run' compares with, from the saved runs  (--env <name>; every run keeps it up to date by itself)

Run options:
  --api, -a <name>     Run only this API (repeatable; file name or API name). Its dependsOn APIs run first automatically
  --tag, -t <tag>      Run only APIs with this tag (repeatable)
  --group, -g <g>      Run one API group (its tag or name from config.groups, e.g. template-entity-apis). Given SEVERAL times, every group is its own
                       run and they execute at the same time (output lines are marked with the group name)
  --parallel           Run every API group that has APIs as its own run, all at the same time (same as one --group per group)
  --test <text>        Run only tests whose name contains <text> (in the APIs you named)
  --scenario <s>       positive | negative | all (default all). A negative run also executes the positive steps that create the data the negative tests need (marked setup)
  --versions <v,v>     Only the tests of these API versions, e.g. v1,v2 (the /v1/ /v2/ ... of the request path; default: every version), or "latest" = only the newest version
                       the suite has of every API call (what the viewer's New run selects by default). Tests of the other versions that create data the chosen ones
                       need still run, marked setup. The token pre-test and tests without a version always run
  --deps <mode>        full (default): the APIs a chosen API depends on run all their tests; setup: only the setup steps that are needed (what the viewer does)
  --name <text>        Name of the run (default: a suggestion such as "Accounts · Positive · sat · 4 Nov 02:46")
  --env, -e <name>     Environment from config/config.json (default: config.defaultEnv or $API_ENV): its base URL, its login client (envPrefix) and its tenant header
  --assertions <set>   The expectations that judge the run: standard (the expect of each test) or a release, e.g. 2026.09 / 2026.11 (the expectRelease of the tests that have one;
                       the others keep their standard expect). Default: the one saved with "Set as default" in the viewer, else the environment's own vars.release, else standard
  --confirm-env <name> Needed for a production environment (config environments.<name>.production): repeat the environment name to confirm the run
  --bail               Stop at the first failure
  --out <dir>          Report directory (default reports/<timestamp>, mirrored to reports/latest)
  --no-report          Skip writing report files
  --quiet, -q          Print only failures and the summary

Other options:
  --strict             validate: treat warnings as errors
`;

const C = { green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', dim: '\x1b[2m', bold: '\x1b[1m', reset: '\x1b[0m' };
const color = process.stdout.isTTY ? C : Object.fromEntries(Object.keys(C).map((k) => [k, '']));
const ICON = {
  passed: `${color.green}✔${color.reset}`, failed: `${color.red}✘${color.reset}`, error: `${color.red}!${color.reset}`, skipped: `${color.dim}-${color.reset}`,
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    api: { type: 'string', short: 'a', multiple: true }, tag: { type: 'string', short: 't', multiple: true },
    test: { type: 'string' }, env: { type: 'string', short: 'e' }, assertions: { type: 'string' }, 'confirm-env': { type: 'string' }, bail: { type: 'boolean' },
    out: { type: 'string' }, 'no-report': { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' },
    strict: { type: 'boolean' }, md: { type: 'boolean' }, run: { type: 'string' }, keep: { type: 'string' }, format: { type: 'string' },
    scenario: { type: 'string' }, deps: { type: 'string' }, name: { type: 'string' }, versions: { type: 'string', multiple: true },
    group: { type: 'string', short: 'g', multiple: true }, parallel: { type: 'boolean' },
    'dry-run': { type: 'boolean' }, remove: { type: 'boolean' }, 'skip-covered': { type: 'boolean' }, regenerate: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const command = positionals[0] ?? 'run';
if (values.help) { console.log(USAGE); process.exit(0); }

const fmtDur = (ms) => (ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const failures = (t) => (t.assertions ?? []).filter((a) => !a.pass).map((a) => `${a.desc} (${a.message})`).join('; ');

function printSummary(result) {
  const s = result.summary;
  console.log(`\n${color.bold}Env ${result.meta.env}${cmText(result.meta.cmEnabled) ? ` (${cmText(result.meta.cmEnabled)})` : ''}${color.reset} | ${s.apis} APIs | ${s.total} tests | ` +
    `${color.green}${s.passed} passed${color.reset} | ${s.failed ? color.red : ''}${s.failed} failed${color.reset} | ${s.errors ? color.red : ''}${s.errors} errors${color.reset} | ` +
    `${s.skipped} skipped | ${s.slower ? `${color.yellow}${s.slower} slower than before (warning)${color.reset} | ` : ''}${fmtDur(result.meta.durationMs)}`);
}

if (command === 'list') {
  const apis = loadApis();
  if (!apis.length) console.log('No APIs defined yet. Add one under apis/.');
  for (const a of apis) {
    console.log(`${color.bold}${a.def?.name ?? a.file}${color.reset} ${color.dim}(${a.file})${color.reset}${a.def?.tags?.length ? ` [${a.def.tags.join(', ')}]` : ''}`);
    if (a.errors.length) console.log(`  ${color.red}invalid: ${a.errors.join('; ')}${color.reset}`);
    for (const t of a.def?.tests ?? []) console.log(`  - ${t.method} ${t.path ?? t.url}  ${color.dim}${t.name}${t.skip ? ' [skipped]' : ''}${color.reset}`);
  }
  console.log(`\nEnvironments: ${Object.entries(loadConfig().environments).map(([k, e]) => `${k}${cmText(cmEnabledOf(e)) ? ` (${cmText(cmEnabledOf(e))})` : ''}`).join(', ')}`);
} else if (command === 'validate') {
  loadEnvFile();
  const apis = loadApis();
  let bad = 0;
  for (const a of apis) {
    if (a.errors.length) { bad++; console.log(`${ICON.failed} ${a.file}\n   - ${a.errors.join('\n   - ')}`); }
    else console.log(`${ICON.passed} ${a.file} (${a.def.tests.length} tests)`);
  }
  const issues = lintSuite(apis, { config: loadConfig(), env: process.env });
  const errors = issues.filter((i) => i.level === 'error');
  const warnings = issues.filter((i) => i.level === 'warning');
  const show = (list, label, c) => {
    if (!list.length) return;
    console.log(`\n${c}${label} (${list.length})${color.reset}`);
    for (const i of list) console.log(`  ${i.file} ${color.dim}${i.where}${color.reset}: ${i.message}`);
  };
  show(errors, 'Errors - these will break at run time', color.red);
  show(warnings, 'Warnings', color.yellow);
  const info = issues.filter((i) => i.level === 'info');
  if (info.length) console.log(`\n${color.dim}${info.map((i) => `${i.file}: ${i.message}`).join(' | ')}${color.reset}`);
  console.log(`\n${apis.length} file(s): ${bad} invalid, ${errors.length} lint error(s), ${warnings.length} warning(s)`);
  process.exit(bad || errors.length || (values.strict && warnings.length) ? 1 : 0);
} else if (command === 'runs') {
  const runs = listRuns();
  if (!runs.length) console.log('No runs yet. Run: npm test');
  for (const r of runs) {
    const s = r.summary;
    const status = r.status && r.status !== 'finished' ? `  ${color.yellow}${r.status}${color.reset}` : '';
    console.log(`${r.id}  ${r.env.padEnd(6)} ${(cmText(r.cmEnabled) || '').padEnd(6)} ${String(s.total).padStart(4)} tests  ${color.green}${s.passed} passed${color.reset}  ${s.failed + s.errors ? color.red : color.dim}${s.failed + s.errors} failed${color.reset}  ${fmtDur(r.durationMs)}${status}`);
  }
} else if (command === 'summary') {
  const run = readRun(values.run ?? 'latest');
  if (!run) { console.error('No such run. List runs with: node src/cli.js runs'); process.exit(2); }
  console.log(`Run ${values.run ?? 'latest'} (${run.meta.startedAt})`);
  printSummary(run);
  const bad = run.apis.flatMap((a) => a.tests.filter((t) => ['failed', 'error'].includes(t.status)).map((t) => ({ a, t })));
  if (bad.length) console.log(`\n${color.red}Failures and errors${color.reset}`);
  for (const { a, t } of bad) {
    console.log(`  ${ICON[t.status]} [${a.name}] ${t.name}\n      ${t.error ?? failures(t)}`);
    if (t.issue) console.log(`      ${color.yellow}issue: ${t.issue}${color.reset}`);
  }
  process.exit(isGreen(run) ? 0 : 1);
} else if (command === 'issues') {
  const groups = collectIssues();
  const out = values.md ? issuesMarkdown(groups) : groups.map((g, i) => `${i + 1}. ${g.issue}  (${g.tests.length} test${g.tests.length === 1 ? '' : 's'})\n${g.tests.map((t) => `     - [${t.api}] ${t.test}  ${t.lastStatus === 'passed' ? '<- passes now, remove the issue text' : `(${t.lastStatus})`}`).join('\n')}`).join('\n\n');
  if (values.out) { fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true }); fs.writeFileSync(values.out, out); console.log(`Wrote ${values.out}`); }
  else console.log(groups.length ? out : 'No test documents an issue.');
} else if (command === 'control') {
  const cmd = positionals[1];
  if (!COMMANDS.includes(cmd)) { console.error(`Usage: node src/cli.js control ${COMMANDS.join('|')} [--run <id>]`); process.exit(2); }
  const target = values.run ?? listRuns().find((r) => ['running', 'paused'].includes(r.status))?.id;
  if (!target) { console.error('No run is executing.'); process.exit(2); }
  writeControl(path.join(REPORTS_DIR, target), cmd);
  console.log(`${cmd} sent to run ${target} (it takes effect before the next test)`);
} else if (command === 'export') {
  try {
    for (const f of exportRun({ run: values.run, format: values.format ?? 'html', out: values.out })) console.log(`${f.format.toUpperCase().padEnd(4)} ${f.file}  (${(f.bytes / 1048576).toFixed(1)} MB)`);
  } catch (e) {
    console.error(`${color.red}${e.message}${color.reset}`);
    process.exit(2);
  }
} else if (command === 'lower-versions') {
  // where an API call is tested at version N, versions 1 .. N-1 exist too: copy the tests that are safe to repeat to each of them (src/derive.js)
  try {
    if (!values.api?.length) throw new Error('Name the APIs: node src/cli.js lower-versions --api <name|file> [--api ...] [--dry-run] [--remove] [--regenerate] [--skip-covered]');
    const everything = loadApis();
    const targets = values.api.map((k) => { const e = findApi(everything, k); if (!e) throw new Error(`API "${k}" not found. Run "list" to see available APIs.`); if (e.errors.length) throw new Error(`${e.file} is invalid: ${e.errors.join('; ')}`); return e; });
    // every lower version gets its copies, whatever hand-written tests exist for the call; --skip-covered leaves out the versions a call already has REAL tests at (anywhere in the suite)
    const covered = values['skip-covered'] ? coveredVersions(everything.filter((e) => !e.errors.length).map((e) => e.def)) : new Set();
    for (const e of targets) {
      const before = e.def.tests.length;
      let tests, line;
      if (values.remove) { tests = withoutCopies(e.def.tests); line = `${e.file}: removed ${before - tests.length} generated lower-version test(s)`; }
      else {
        const out = deriveLowerTests(e.def, { covered, regenerate: values.regenerate });
        tests = out.tests;
        const per = Object.entries(out.report.byVersion).map(([v, n]) => `${v.toUpperCase()} ${n}`).join(', ') || 'none';
        const nc = out.report.notCopied;
        line = `${e.file}: ${out.report.copies} lower-version test(s) + ${out.report.restores} restore step(s) from ${out.report.sources} test(s) above v1 (${per}), ${out.report.kept} already there and kept | not copied: ${nc.unsafe.length} unsafe, ${nc.covered} already covered, ${nc.skipped} skipped`;
        const reasons = {};
        for (const u of nc.unsafe) (reasons[u.why] ??= []).push(u.test);
        for (const [why, names] of Object.entries(reasons)) line += `\n    ${names.length} not copied because ${why}${names.length <= 3 ? `: ${names.join('; ')}` : ''}`;
      }
      console.log(line);
      if (!values['dry-run']) fs.writeFileSync(path.join(APIS_DIR, e.file), `${JSON.stringify({ ...e.def, tests }, null, 2)}\n`);
    }
    if (values['dry-run']) console.log(`${color.dim}dry run: nothing was written${color.reset}`);
  } catch (e) {
    console.error(`${color.red}${e.message}${color.reset}`);
    process.exit(2);
  }
} else if (command === 'baseline') {
  const env = values.env ?? loadConfig().defaultEnv;
  const map = rebuildBaseline(env);
  let all = {}; try { all = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')); } catch { /* none yet */ }
  writeJsonAtomic(BASELINE_FILE, { ...all, [env]: map });
  console.log(`Baseline of "${env}" rebuilt from the saved runs: ${Object.keys(map).length} tests (${BASELINE_FILE}).`);
} else if (command === 'prune') {
  const keep = Number(values.keep ?? loadConfig().settings?.reportsKeep ?? 40);
  const removed = pruneRuns(keep);
  console.log(`Kept the newest ${keep} run(s); deleted ${removed.length}.`);
} else if (command === 'run' && (values.parallel || (values.group?.length ?? 0) > 1)) {
  // every group is its own run (own process, own folder, own variables); they execute side by side and the exit code is the worst of them
  try {
    if (values.api?.length || values.tag?.length) throw new Error('--parallel / several --group run whole API groups: do not combine them with --api or --tag');
    const config = loadConfig();
    const explicit = Boolean(values.group?.length);
    const wanted = explicit ? [...new Map(values.group.map((k) => resolveGroup(config, k)).map((g) => [g.tag, g])).values()] : configuredGroups(config).filter((g) => !g.standalone);   // --parallel without names starts the regression groups, not the on-demand Smoke Suite
    const runnable = [];
    for (const g of wanted) {
      try { planRun({ group: g.tag, env: values.env, scenario: values.scenario, versions: values.versions, assertions: values.assertions, dependencies: values.deps }); runnable.push(g); } catch (e) {
        if (!/^Nothing to run/.test(e.message) || explicit) throw e;     // --parallel quietly leaves out a group that has no APIs yet; asking for one by name is an error
        console.log(`${color.dim}${g.name}: no APIs yet, not run${color.reset}`);
      }
    }
    if (!runnable.length) throw new Error('No API group has APIs to run.');
    console.log(`${color.bold}${runnable.length === 1 ? 'One group' : `${runnable.length} groups, each its own run, at the same time`}:${color.reset} ${runnable.map((g) => g.name).join(' | ')}`);
    const flags = [['--env', values.env], ['--assertions', values.assertions], ['--confirm-env', values['confirm-env']], ['--scenario', values.scenario], ['--versions', values.versions?.join(',')], ['--deps', values.deps], ['--test', values.test]].flatMap(([f, v]) => (v ? [f, v] : []));
    const passthrough = [...flags, ...(values.bail ? ['--bail'] : []), ...(values.quiet ? ['--quiet'] : []), ...(values['no-report'] ? ['--no-report'] : [])];
    const results = await runGroupsInParallel(runnable, { passthrough, name: values.name });
    console.log(`\n${color.bold}Groups${color.reset}`);
    for (const r of results) console.log(`  ${r.code === 0 ? ICON.passed : ICON.failed} ${r.group.name}  ${color.dim}run ${r.id}${color.reset}${r.code === 0 ? '' : `  (exit code ${r.code})`}`);
    process.exit(Math.max(...results.map((r) => r.code)));
  } catch (e) {
    console.error(`${color.red}${e.message}${color.reset}`);
    process.exit(2);
  }
} else if (command === 'run') {
  try {
    const result = await runSuite({
      env: values.env, confirmEnv: values['confirm-env'], apis: values.api, tags: values.tag, test: values.test, bail: values.bail, group: values.group?.[0],
      scenario: values.scenario, versions: values.versions, assertions: values.assertions, dependencies: values.deps, name: values.name,
      live: values['no-report'] ? false : (values.out ? { dir: path.resolve(values.out) } : undefined),
      onStart: (s) => console.log(`${color.bold}${s.name}${color.reset} ${color.dim}(${s.total} tests, ${s.env}${cmText(s.cmEnabled) ? ` ${cmText(s.cmEnabled)}` : ''}, run ${s.id})${color.reset}`),
      onProgress: (e) => {
        if (e.type === 'api') {
          console.log(`\n${color.bold}${e.api.name}${color.reset} ${color.dim}(${e.api.file})${color.reset}${e.api.setupError ? `\n  ${color.red}${e.api.setupError}${color.reset}` : ''}`);
          return;
        }
        const { test: t } = e;
        if (!values.quiet || ['failed', 'error'].includes(t.status)) {
          console.log(`  ${ICON[t.status]} ${t.name} ${color.dim}${t.durationMs}ms${t.response ? ` HTTP ${t.response.status}` : ''}${t.attempts > 1 ? ` (${t.attempts} attempts)` : ''}${t.setup ? ' (setup)' : ''}${t.tokenRefresh ? ' (token refreshed)' : ''}${t.networkRetries ? ` (network retry x${t.networkRetries})` : ''}${color.reset}`);
        }
        if (t.overLimit) console.log(`      ${color.yellow}⚠ slow: ${fmtDur(t.overLimit.ms)} against its limit of ${fmtDur(t.overLimit.limitMs)} - a warning, not a failure${color.reset}`);
        if (t.perf) console.log(`      ${color.yellow}⚠ performance warning: ${fmtDur(t.perf.ms)} against ${fmtDur(t.perf.previousMs)} the last time (+${t.perf.percent}%) - a warning, the test passed${color.reset}`);
        if (t.status === 'failed') t.assertions.filter((a) => !a.pass).forEach((a) => console.log(`      ${color.red}${a.desc}: ${a.message}${color.reset}`));
        if (t.status === 'error') console.log(`      ${color.red}${t.error}${color.reset}`);
        if (t.issue && ['failed', 'error'].includes(t.status)) console.log(`      ${color.yellow}issue: ${t.issue}${color.reset}`);
      },
    });
    printSummary(result);
    const cs = result.meta.criticalStop;
    if (cs) console.log(`${color.red}${color.bold}RUN STOPPED - critical step failed:${color.reset}${color.red} ${cs.api} / ${cs.test}${cs.why ? ` (${cs.why})` : ''}\n  ${cs.reason}\n  ${cs.notRun} planned test(s) were not run. The result is a failure.${color.reset}`);
    else if (result.meta.status === 'stopped') console.log(`${color.yellow}Stopped by the user: the tests that had not started were not run.${color.reset}`);
    if (!values['no-report'] && result.summary.apis) {
      const out = writeReports(result, values.out, { keep: loadConfig().settings?.reportsKeep ?? 40 });
      console.log(`Report: ${out.html}${out.pruned.length ? `  ${color.dim}(pruned ${out.pruned.length} old run(s))${color.reset}` : ''}`);
    }
    if (!result.summary.apis) console.log('No APIs matched. Add definitions under apis/ or loosen the filters.');
    process.exit(isGreen(result) && result.meta.status === 'finished' ? 0 : 1);
  } catch (e) {
    console.error(`${color.red}${e.message}${color.reset}`);
    process.exit(2);
  }
} else {
  console.log(USAGE);
  process.exit(2);
}
