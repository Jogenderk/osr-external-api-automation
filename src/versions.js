// API versions: the same operation can exist in several versions (/v1/, /v2/, /v3/, /v4/ in the path). A run can be limited to some of them.
// The version of a test is its `version` field ("v2" or 2) when it has one, else the first /v<N>/ segment of its path. A test without a version
// (the path has none and no `version`) belongs to no version: it runs whatever versions are chosen.

const PATH_VERSION = /\/v(\d+)(?=\/|$|\?)/i;

/** "v3" / "V3" / 3 / "3" -> "v3"; anything else -> null. */
export function normalizeVersion(value) {
  const m = /^v?(\d{1,3})$/i.exec(String(value ?? '').trim());
  return m ? `v${Number(m[1])}` : null;
}

/** The version of a test ("v1", "v3", ...) or null when it has none. */
export function versionOf(test) {
  const explicit = normalizeVersion(test?.version);
  if (explicit) return explicit;
  const path = String(test?.path ?? test?.url ?? '');
  const m = PATH_VERSION.exec(path.split('?')[0]);
  return m ? `v${Number(m[1])}` : null;
}

/** Sorts "v2" before "v10". */
export const compareVersions = (a, b) => Number(String(a).slice(1)) - Number(String(b).slice(1));

/**
 * Cleans a list of versions asked for (CLI "v1,v2", array, repeated flags): normalised, no repeats, sorted. undefined / null / "" = no limit (null).
 * Throws on something that is not a version, so a typo never silently runs nothing or everything.
 */
export function cleanVersions(value) {
  if (value === undefined || value === null || value === '') return null;
  const parts = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  if (!parts.length) return null;
  const out = new Set();
  for (const p of parts) {
    const v = normalizeVersion(p);
    if (!v) throw new Error(`Unknown version "${p}". Use v1, v2, v3 ... (several: v1,v2)`);
    out.add(v);
  }
  return [...out].sort(compareVersions);
}

/** The word that asks for the newest version of every API call instead of a list of versions. */
export const LATEST = 'latest';

/**
 * What a run is asked to do about versions: null = every version, 'latest' = the newest version of every API call, or a clean list ['v1', 'v2'].
 * 'latest' cannot be mixed with specific versions (it would be unclear which one wins).
 */
export function parseVersionChoice(value) {
  if (value === undefined || value === null || value === '') return null;
  const parts = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === LATEST)) return cleanVersions(parts);
  if (parts.some((p) => p.toLowerCase() !== LATEST)) throw new Error(`"${LATEST}" cannot be combined with specific versions (${parts.join(', ')}): choose the latest versions OR a list of versions`);
  return LATEST;
}

/**
 * The API call a test makes, with the version taken out: "POST /statutory-reporting/vN/reporting-entities/{x}/journals". Every version of the same call has the same key
 * (the ids in the path are placeholders in the definitions, all of them count as {x}; the query does not count).
 */
export function operationKey(test) {
  const path = String(test?.path ?? test?.url ?? '').split('?')[0].replace(/\{\{[^}]*\}\}/g, '{x}').replace(/\/v\d+(?=\/|$)/i, '/vN').replace(/\/+$/, '');
  return `${String(test?.method ?? '').toUpperCase()} ${path}`;
}

/**
 * Map(operationKey -> the highest version number any test of that call uses). Built from ALL the tests of the suite, so a test is "latest" whatever is selected.
 * The map also carries `single`: the Set of the calls that exist in ONE version only (V1 is the first version, not a later one: a call with nothing but V1 has no
 * newer and no older version, so it is neither "latest" nor "lower").
 */
export function latestIndex(tests) {
  const latest = new Map(), lowest = new Map();
  for (const t of tests) {
    const v = versionOf(t);
    if (!v) continue;
    const key = operationKey(t), n = Number(v.slice(1));
    if (n > (latest.get(key) ?? -1)) latest.set(key, n);
    if (n < (lowest.get(key) ?? Infinity)) lowest.set(key, n);
  }
  latest.single = new Set([...latest.keys()].filter((key) => lowest.get(key) === latest.get(key)));
  return latest;
}

/**
 * The role of a test among the versions of its call: 'latest' (the highest of several versions), 'lower' (an older one of them), 'only' (the call exists in one
 * version only: the default version, neither newer nor older) or null (no version at all, e.g. the token call).
 * A generated lower-version copy and its restore step (derivedFrom, src/derive.js) always belong to the lower-version pass, whatever version their path has.
 */
export function versionRole(test, latest) {
  if (test?.derivedFrom) return 'lower';
  const v = versionOf(test);
  if (!v) return null;
  const key = operationKey(test);
  if (latest.single?.has(key)) return 'only';
  return (latest.get(key) ?? -1) > Number(v.slice(1)) ? 'lower' : 'latest';
}

/** The only version a call has: it runs in the latest-versions run AND in the lower-versions run (it is on both sides), whatever versions are chosen. */
export const isOnlyVersion = (test, latest) => versionRole(test, latest) === 'only';

/** An older version of a call that the suite also tests in a newer one. */
export const isLowerVersion = (test, latest) => versionRole(test, latest) === 'lower';

/** Not an older version: the newest of several, the only one of a call, or a test without a version. */
export const isLatestVersion = (test, latest) => !isLowerVersion(test, latest);

/** { v1: 12, v3: 4 } for a list of tests (tests without a version are not counted). */
export function countVersions(tests) {
  const counts = {};
  for (const t of tests) { const v = versionOf(t); if (v) counts[v] = (counts[v] ?? 0) + 1; }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => compareVersions(a, b)));
}

/** "V1 + V3" or "Latest versions" for a run name, or '' when no limit is set. */
export const versionsLabel = (versions) => (versions === LATEST ? 'Latest versions' : Array.isArray(versions) && versions.length ? versions.map((v) => v.toUpperCase()).join(' + ') : '');
