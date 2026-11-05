// Tests that only make sense for one kind of environment.
//   "when": { "cmEnabled": true }   runs the test only where config.environments.<env>.vars.cmEnabled is true (the comparison is on the text: true = "true").
// Several names: all of them must match. A variable the environment does not define never matches, so the test is not part of that run (it is left out of the plan
// and the counts, it is not shown as skipped). Example: a call without X-Lonestar-Cmid is refused with 401 on a tenant with the client manager enabled and works on
// a tenant without it - one test for each kind, `when: { cmEnabled: true }` and `when: { cmEnabled: false }`.

/** True when the test applies to an environment whose config vars are `vars`. A test without `when` applies everywhere. */
export function appliesHere(test, vars = {}) {
  const when = test?.when;
  if (when === undefined || when === null) return true;
  return Object.entries(when).every(([name, expected]) => vars?.[name] !== undefined && String(vars[name]) === String(expected));
}

/** The tests of a definition that apply to an environment. */
export const applicableTests = (def, vars) => (def?.tests ?? []).filter((t) => appliesHere(t, vars));
