// API groups (Reporting Entity APIs, Template Entity APIs, ...): config.groups = [{ tag, name }]. An API belongs to the group whose tag it carries.
// A group can be run on its own, and runs of DIFFERENT groups may execute at the same time (each one is its own process with its own variables);
// two runs that touch the same group never do, because they would work on the same data.

/** The groups of config.groups in tab order: { tag, name }. Junk entries and repeated tags are dropped; no groups configured = []. */
export function configuredGroups(config) {
  const groups = config?.groups;
  if (!Array.isArray(groups)) return [];
  const seen = new Set();
  return groups.filter((g) => g && typeof g.tag === 'string' && g.tag.trim() && typeof g.name === 'string' && g.name.trim() && !seen.has(g.tag) && seen.add(g.tag))
    .map((g) => ({ tag: g.tag.trim(), name: g.name.trim(), ...(g.standalone === true ? { standalone: true } : {}) }));
}

/**
 * "standalone": true on a group (the Smoke Suite) means it runs on demand only: the APIs that carry its tag are left out of a full run, `--parallel` does not start it
 * and the viewer does not tick it by default. Asking for it by name (`--group smoke`, `--tag smoke`, `--api <name>`, the viewer's group / API choice) runs it.
 */
export const standaloneTags = (config) => configuredGroups(config).filter((g) => g.standalone).map((g) => g.tag);

/** One group, asked for by its tag or its name (case does not matter). Throws a message that lists the groups that exist. */
export function resolveGroup(config, key) {
  const groups = configuredGroups(config);
  const k = String(key ?? '').trim().toLowerCase();
  const found = groups.find((g) => g.tag.toLowerCase() === k || g.name.toLowerCase() === k);
  if (found) return found;
  throw new Error(groups.length
    ? `Unknown group "${key}". Available: ${groups.map((g) => `${g.tag} (${g.name})`).join(', ')}`
    : `Unknown group "${key}": config.groups defines no group`);
}

/**
 * The groups a run touches, in config order: the group tags carried by the APIs it executes. The pre-test (the token) does not count: every run
 * has it and it changes no data. [] = no group known (no groups configured, or only ungrouped APIs).
 */
export function groupsOfPlan(plan, config) {
  const tags = new Set(plan.filter((p) => p.role !== 'pre-test').flatMap((p) => p.tags ?? []));
  return configuredGroups(config).map((g) => g.tag).filter((t) => tags.has(t));
}

/** Two runs may not execute at the same time when they touch a common group. A run with no known group conflicts with every other run. */
export function groupsConflict(a, b) {
  if (!a?.length || !b?.length) return true;
  return a.some((g) => b.includes(g));
}
