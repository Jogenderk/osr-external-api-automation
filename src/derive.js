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
  const { extract, setVars, provides, issue, skip, name, description, ...rest } = structuredClone(t);   // a copy never stores values (the source's stay), never repeats a documented defect, never starts skipped
  const path = String(rest.path).replace(new RegExp(`/v${from}(?=/|$|\\?)`, 'i'), `/v${k}`);
  return {
    name: `${name} [V${k}]`,
    derivedFrom: name,
    description: `Lower version copy of "${name}": the same request sent to V${k}. The expectations start as those of V${from} and are adjusted to what V${k} really answers.${description ? ` Source: ${description}` : ''}`,
    ...rest,
    path,
  };
}

/** The tests of an API without its generated copies. */
export const withoutCopies = (tests) => tests.filter((t) => !t.derivedFrom);

/**
 * Copies of the safe tests of one API at every lower version, each right after its source.
 * covered: Set of "<operationKey>|<k>" for calls that already have REAL tests at version k somewhere in the suite (those versions are not copied again).
 * Returns { tests, report } - the new list of tests (existing copies are replaced) and what was copied / left out and why.
 */
export function deriveLowerTests(def, { covered = new Set() } = {}) {
  const sources = withoutCopies(def.tests ?? []);
  const used = new Set(sources.map((t) => t.name));
  const report = { sources: 0, copies: 0, byVersion: {}, notCopied: { unsafe: [], covered: 0, skipped: 0 } };
  const tests = [];
  for (const t of sources) {
    tests.push(t);
    const from = pathVersion(t);
    if (!from || from < 2) continue;
    report.sources++;
    if (t.skip) { report.notCopied.skipped++; continue; }
    const why = unsafeReason(t);
    if (why) { report.notCopied.unsafe.push({ test: t.name, version: `v${from}`, why }); continue; }
    for (let k = from - 1; k >= 1; k--) {
      if (covered.has(`${operationKey(t)}|${k}`)) { report.notCopied.covered++; continue; }
      const copy = lowerCopy(t, from, k);
      for (let n = 2; used.has(copy.name); n++) copy.name = `${t.name} [V${k}] (${n})`;
      used.add(copy.name);
      tests.push(copy);
      report.copies++;
      report.byVersion[`v${k}`] = (report.byVersion[`v${k}`] ?? 0) + 1;
    }
  }
  return { tests, report };
}

/** "<operationKey>|<k>" for every call that is tested at version k by a REAL test (not a generated copy) in any of the given API definitions. */
export function coveredVersions(defs) {
  const covered = new Set();
  for (const def of defs) for (const t of withoutCopies(def?.tests ?? [])) { const v = pathVersion(t); if (v) covered.add(`${operationKey(t)}|${v}`); }
  return covered;
}
