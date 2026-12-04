// Lower-version tests: where the suite tests an API call at version N, the versions 1 .. N-1 of that call exist too and must be covered.
// This module COPIES the tests that are safe to repeat to every lower version, as real tests of the same API file, right after their source test
// (so they run in the same data state). Their expectations start as the latest version's; they are then adjusted, test by test, to what the lower
// version really answers (the probe workflow of the add-api skill). A copy carries `derivedFrom` (the name of its source), so a generated file can be
// regenerated or cleaned at any time: `node src/cli.js lower-versions`.
import { operationKey } from './versions.js';

const PATH_VERSION = /\/v(\d+)(?=\/|$)/i;
const REPEATABLE_WRITES = ['PUT', 'PATCH'];            // an update with the same body twice leaves the same state ... unless the body is random
const DYNAMIC = /\{\{\s*\$(?!badGuid\b)\w+/;           // {{$randomString}}, {{$uuid}}, {{$randomDate}} ...: another value on every use ({{$badGuid}} is a constant kind of value)

/** The version number in the PATH of a test (/v3/ -> 3), or null. Only the path counts: a copy rewrites the path, so a version that is just a `version` field cannot be copied. */
export const pathVersion = (t) => { const m = PATH_VERSION.exec(String(t?.path ?? '').split('?')[0]); return m ? Number(m[1]) : null; };

const isNegative = (t) => t.scenario === 'negative' || (t.scenario !== 'positive' && [].concat(t.expect?.status ?? []).some((s) => s >= 400));

/**
 * A POST that can be sent a second time right after its source without breaking anything:
 *  - a bulk request (a list of commands): a create makes another item, an edit sets the same values again, an empty list or an unknown command does nothing;
 *    a list with a delete cannot be repeated (the second request finds nothing left to delete), nor can an all-in-one request that holds one;
 *  - a single journal create (the path ends with /journals): the platform accepts duplicates (the same referenceId, the same accounts).
 * Any other positive POST may collide with what its source made.
 */
export function isRepeatablePost(t) {
  if (Array.isArray(t.body)) return !t.body.some((c) => c?.command === 'delete');
  return /\/journals$/i.test(String(t.path ?? '').split('?')[0]);
}

/**
 * Why a test must NOT be copied to another version (null = it is safe to repeat right after its source).
 *  - a request that is rejected changes nothing, so it is always safe;
 *  - reads (GET / HEAD) change nothing;
 *  - an update (PUT / PATCH) with the same body twice is the same update, unless its body holds random values;
 *  - a create (POST) is repeatable only in the cases of isRepeatablePost; a delete would find its data already gone: that needs its own, self-contained test.
 */
export function unsafeReason(t) {
  if (t.poll) return 'it polls an operation';
  if (isNegative(t)) return null;
  const m = String(t.method ?? '').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(m)) return null;
  if (REPEATABLE_WRITES.includes(m)) return DYNAMIC.test(JSON.stringify([t.path, t.query, t.headers, t.body, t.form, t.rawBody])) ? 'its body holds random values, so a second request would write other data' : null;
  if (m === 'POST') return isRepeatablePost(t) ? null : 'a create repeated at another version would collide with the data of the original (or a bulk request with a delete would find nothing left to delete)';
  if (m === 'DELETE') return 'a delete repeated at another version would find its data already gone';
  return 'unknown kind of request';
}

/** The copy of one test for version k (the source is at version `from`): same request and expectations, no variables of its own, a path at /v<k>/. */
export function lowerCopy(t, from, k) {
  const { extract, setVars, provides, critical, issue, skip, name, description, ...rest } = structuredClone(t);   // a copy never stores values (the source's stay), never repeats a documented defect, never starts skipped
  const path = String(rest.path).replace(new RegExp(`/v${from}(?=/|$|\\?)`, 'i'), `/v${k}`);
  return {
    name: `${name} [V${k}]`,
    derivedFrom: name,
    description: `Lower version copy of "${name}": the same request sent to V${k}. The expectations start as those of V${from} and are adjusted to what V${k} really answers.${description ? ` Source: ${description}` : ''}`,
    ...rest,
    path,
  };
}

/**
 * Does a lower-version copy of this test leave the data in a state the NEXT tests of the latest version could misread? Yes for an update (PUT / PATCH) and a bulk edit:
 * a lower version may store the same values differently (unrounded, another date format) or apply the valid part of a rejected request. Such a source gets a restore step.
 */
export function needsRestore(t) {
  const m = String(t.method ?? '').toUpperCase();
  return REPEATABLE_WRITES.includes(m) || (m === 'POST' && Array.isArray(t.body) && t.body.some((c) => c?.command === 'edit'));
}

/** The restore step of a source: the same request sent again to the source's own version, right after its lower-version copies, so the later tests see the data as the latest version stores it. */
export function restoreStep(t, from) {
  const { extract, setVars, provides, critical, issue, skip, name, description, ...rest } = structuredClone(t);
  return {
    name: `${name} [restore V${from}]`,
    derivedFrom: name,
    description: `Restores the data after the lower-version copies of "${name}": the same request sent to V${from} again, because a lower version may store the same values differently (unrounded, another date format) and the next tests of V${from} would misread them. It belongs to the lower-version pass.${description ? ` Source: ${description}` : ''}`,
    ...rest,
  };
}

/** The tests of an API without its generated copies. */
export const withoutCopies = (tests) => tests.filter((t) => !t.derivedFrom);

/**
 * Copies of the safe tests of one API at every lower version, each right after its source (an update or bulk edit gets a restore step after its copies).
 * A copy or restore step that already exists (same name) is KEPT as it is, so expectations adjusted by hand survive; one whose source is gone is dropped.
 *   regenerate: true  - ignore the existing ones and make every copy again (the expectations start over as the source's)
 *   covered: Set of "<operationKey>|<k>" for calls that already have REAL tests at version k somewhere in the suite (those versions are not copied)
 * Returns { tests, report } - the new list of tests and what was made / kept / left out and why.
 */
export function deriveLowerTests(def, { covered = new Set(), regenerate = false } = {}) {
  const sources = withoutCopies(def.tests ?? []);
  const existing = regenerate ? new Map() : new Map((def.tests ?? []).filter((t) => t.derivedFrom).map((t) => [t.name, t]));
  const used = new Set(sources.map((t) => t.name));
  const report = { sources: 0, copies: 0, restores: 0, kept: 0, byVersion: {}, notCopied: { unsafe: [], covered: 0, skipped: 0 } };
  const tests = [];
  /** the existing test of that name when it still belongs to this source, else the new one (named so that no other test has the name) */
  const place = (fresh, source) => {
    const prior = existing.get(fresh.name);
    if (prior && prior.derivedFrom === source.name && !used.has(prior.name)) { used.add(prior.name); report.kept++; return prior; }
    const base = fresh.name;
    for (let n = 2; used.has(fresh.name); n++) fresh.name = `${base} (${n})`;
    used.add(fresh.name);
    return fresh;
  };
  for (const t of sources) {
    tests.push(t);
    const from = pathVersion(t);
    if (!from || from < 2) continue;
    report.sources++;
    if (t.skip) { report.notCopied.skipped++; continue; }
    const why = unsafeReason(t);
    if (why) { report.notCopied.unsafe.push({ test: t.name, version: `v${from}`, why }); continue; }
    let made = 0;
    for (let k = from - 1; k >= 1; k--) {
      if (covered.has(`${operationKey(t)}|${k}`)) { report.notCopied.covered++; continue; }
      tests.push(place(lowerCopy(t, from, k), t));
      made++; report.copies++;
      report.byVersion[`v${k}`] = (report.byVersion[`v${k}`] ?? 0) + 1;
    }
    if (made && needsRestore(t)) { tests.push(place(restoreStep(t, from), t)); report.restores++; }
  }
  return { tests, report };
}

/** "<operationKey>|<k>" for every call that is tested at version k by a REAL test (not a generated copy) in any of the given API definitions. */
export function coveredVersions(defs) {
  const covered = new Set();
  for (const def of defs) for (const t of withoutCopies(def?.tests ?? [])) { const v = pathVersion(t); if (v) covered.add(`${operationKey(t)}|${v}`); }
  return covered;
}
