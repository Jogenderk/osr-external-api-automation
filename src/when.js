// Tests that only make sense for one kind of environment.
//   "when": { "cmEnabled": true }   runs the test only where config.environments.<env>.vars.cmEnabled is true (the comparison is on the text: true = "true").
// Several names: all of them must match. A variable the environment does not define never matches, so the test is not part of that run (it is left out of the plan
// and the counts, it is not shown as skipped). Example: a call without X-Lonestar-Cmid is refused with 403 on a tenant with the client manager enabled and works on
// a tenant without it - one test for each kind, `when: { cmEnabled: true }` and `when: { cmEnabled: false }`.
//
// Expectations of a release of the API under test:
//   "expectRelease": { "2026.09": { "status": 404, ... } }   what the test expects (a COMPLETE expect, not a patch) where
// config.environments.<env>.vars.release is "2026.09". An environment without `release`, or a test without an entry for it, uses the normal `expect`.

/** True when the test applies to an environment whose config vars are `vars`. A test without `when` applies everywhere. */
export function appliesHere(test, vars = {}) {
  const when = test?.when;
  if (when === undefined || when === null) return true;
  return Object.entries(when).every(([name, expected]) => vars?.[name] !== undefined && String(vars[name]) === String(expected));
}

const resolved = new WeakMap();   // test -> { release -> copy of the test with that release's expect }: the same object comes back every time

/** The test as it runs in an environment of `release`: its `expectRelease[release]` replaces `expect`; without one the test itself is returned (the same object). */
export function forRelease(test, release) {
  const alt = release === undefined || release === null ? undefined : test?.expectRelease?.[String(release)];
  if (!alt) return test;
  let byRelease = resolved.get(test);
  if (!byRelease) resolved.set(test, (byRelease = new Map()));
  if (!byRelease.has(String(release))) byRelease.set(String(release), { ...test, expect: alt });
  return byRelease.get(String(release));
}

/** The tests of a definition that apply to an environment, with the expectations of that environment's release. */
export const applicableTests = (def, vars) => (def?.tests ?? []).filter((t) => appliesHere(t, vars)).map((t) => forRelease(t, vars?.release));
