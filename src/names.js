// Run names: every run gets an auto-suggested name (what was run, which scenario, where, when) that the user can change.
// The name lives next to the results in reports/<run>/run.json, so renaming never rewrites the (large) results.json.
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './live.js';
import { versionsLabel } from './versions.js';

const API_PREFIX = 'Statutory Reporting - ';
export const SCENARIOS = ['all', 'positive', 'negative'];
const SCENARIO_LABEL = { all: 'All scenarios', positive: 'Positive', negative: 'Negative' };

export const shortApiName = (name) => (String(name).startsWith(API_PREFIX) ? String(name).slice(API_PREFIX.length) : String(name));
const stamp = (d) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(',', '');

/**
 * "Full run · All scenarios · sat · 4 Nov 02:46", "Accounts + Journals · Positive · sat · 4 Nov 02:46". `apis` = names of the APIs the user chose (empty = full run).
 * `scope` replaces the first part ("Reporting Entity APIs · All scenarios · sat · 4 Nov 02:46": a run of one group).
 * The assertion set that judges the run is NOT part of the name (the user, 2026-12-08: "no need to show 2026.09 assertions in the test name"); the run header
 * and the New run panel show it as a chip / in the summary line.
 */
export function suggestRunName({ apis = [], scope: given, scenario = 'all', versions, env, at = new Date() } = {}) {
  const names = apis.map(shortApiName);
  const scope = given ?? (!names.length ? 'Full run' : names.length <= 3 ? names.join(' + ') : `${names.length} APIs`);
  // a run limited to some API versions says which ("... · Positive · V1 + V2 · sat · ..."); every version = no mention
  return [scope, SCENARIO_LABEL[scenario] ?? SCENARIO_LABEL.all, versionsLabel(versions), env, stamp(at)].filter(Boolean).join(' · ');
}

/** The name a user typed: control characters removed, spaces collapsed, 1-80 characters. */
export function cleanRunName(value) {
  const name = String(value ?? '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('The run name cannot be empty');
  if (name.length > 80) throw new Error('The run name can have at most 80 characters');
  return name;
}

export const runInfoFile = (dir) => path.join(dir, 'run.json');

/** { name, auto } stored for a run, or null (runs from before names existed). */
export function readRunInfo(dir) {
  try {
    const info = JSON.parse(fs.readFileSync(runInfoFile(dir), 'utf8'));
    return typeof info?.name === 'string' ? info : null;
  } catch { return null; }
}

export function writeRunInfo(dir, { name, auto }) {
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(runInfoFile(dir), { name, auto: Boolean(auto), updatedAt: new Date().toISOString() });
}
