// Assertion sets: WHICH expectations judge a run. The run result, the pass / fail counts and the scenario counts (a test that expects an error is "negative") all follow the set.
//
//   standard                          the `expect` written in every test.
//   a release (2026.09, 2026.11 ...)  the `expectRelease[<release>]` of the tests that have one (src/when.js); a test without an entry for it keeps its standard `expect`,
//                                     so a release nobody has recorded yet (2026.11 today) judges exactly like Standard.
//
// Which set a run uses, the first that applies:
//   1. the run's own choice: the `assertions` option, --assertions, the "Assertions" dropdown of the viewer's New run panel
//   2. the default the user saved with "Set as default" (config/defaults.json): `standard` or a release, the same for every environment
//   3. the environment's own `vars.release` (emea: 2026.09), as before this existed
//   4. standard
// The releases that can be chosen: `config.assertions.releases` (listed order) plus the `vars.release` of every environment.
import fs from 'node:fs';
import { DEFAULTS_FILE } from './paths.js';
import { writeJsonAtomic } from './live.js';

export const STANDARD = 'standard';
const RELEASE_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,19}$/;
const blank = (v) => v === undefined || v === null || v === '';

/** The releases a run can be judged by, in the order of config.assertions.releases, then the release of each environment. */
export function releasesOf(config = {}) {
  const out = [];
  const add = (v) => { if (blank(v)) return; const s = String(v); if (RELEASE_RE.test(s) && s !== STANDARD && !out.includes(s)) out.push(s); };
  (Array.isArray(config.assertions?.releases) ? config.assertions.releases : []).forEach(add);
  Object.values(config.environments ?? {}).forEach((e) => add(e?.vars?.release));
  return out;
}

/** Every set that can be chosen, for the viewer: [{ id, label, tests }]. `tests` = how many tests have their own expectations in it (Standard: every test). */
export function assertionSets(config = {}, apis = []) {
  const tests = apis.flatMap((e) => e.def?.tests ?? []);
  return [
    { id: STANDARD, label: 'Standard', tests: tests.length },
    ...releasesOf(config).map((id) => ({ id, label: id, tests: tests.filter((t) => t.expectRelease && t.expectRelease[id]).length })),
  ];
}

const isSet = (config, value) => value === STANDARD || releasesOf(config).includes(String(value));

/** The saved default: the file's value when it is still a set that exists, else undefined (an unreadable file or a release that was removed from the config is ignored). */
export function savedDefault(config = {}) {
  try {
    const value = JSON.parse(fs.readFileSync(DEFAULTS_FILE, 'utf8'))?.assertions;
    return !blank(value) && isSet(config, value) ? String(value) : undefined;
  } catch { return undefined; }
}

/** Saves (a set id) or clears (null / '') the default used when a run names no set. Returns the saved value (null = cleared). */
export function saveDefault(value, config = {}) {
  if (blank(value)) {
    let rest = {};
    try { rest = JSON.parse(fs.readFileSync(DEFAULTS_FILE, 'utf8')) ?? {}; } catch { /* nothing saved yet */ }
    delete rest.assertions;
    if (Object.keys(rest).length) writeJsonAtomic(DEFAULTS_FILE, rest); else fs.rmSync(DEFAULTS_FILE, { force: true });
    return null;
  }
  if (!isSet(config, value)) throw new Error(`Unknown assertion set "${value}". Available: ${[STANDARD, ...releasesOf(config)].join(', ')}`);
  let rest = {};
  try { rest = JSON.parse(fs.readFileSync(DEFAULTS_FILE, 'utf8')) ?? {}; } catch { /* nothing saved yet */ }
  writeJsonAtomic(DEFAULTS_FILE, { ...rest, assertions: String(value) });
  return String(value);
}

/**
 * The set a run uses: { set: 'standard' | '2026.09', release: null | '2026.09', source: 'run' | 'default' | 'environment' | 'standard' }.
 * `asked` is the run's own choice (undefined, '' or 'default' = not chosen). An unknown name is an error, never a silent fallback.
 */
export function resolveAssertions({ asked, config = {}, envCfg } = {}) {
  const pick = (value, source) => (value === STANDARD ? { set: STANDARD, release: null, source } : { set: String(value), release: String(value), source });
  if (!blank(asked) && asked !== 'default') {
    if (!isSet(config, asked)) throw new Error(`Unknown assertion set "${asked}". Available: ${[STANDARD, ...releasesOf(config)].join(', ')}`);
    return pick(String(asked), 'run');
  }
  const saved = savedDefault(config);
  if (saved !== undefined) return pick(saved, 'default');
  const own = envCfg?.vars?.release;
  if (!blank(own)) return pick(String(own), 'environment');
  return pick(STANDARD, 'standard');
}

/** The config variables of an environment as a run of this set sees them: `release` is the set's release, or absent for Standard (src/when.js reads it). */
export function withRelease(vars = {}, assertions) {
  const { release, ...rest } = vars ?? {};
  return assertions?.release ? { ...rest, release: assertions.release } : rest;
}
