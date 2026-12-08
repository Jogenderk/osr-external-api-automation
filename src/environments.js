// What differs from one environment to the next (config.environments.<key>). The viewer's "New run" panel lists every environment; choosing one switches
// the base URL, the login (the token API signs in with that environment's own client) and the tenant header at once.
//
//   baseUrl     where the API lives.
//   label       the name people know it by, e.g. "APAC (Q10)": shown in the viewer. The key (apac) is what --env takes and what a confirmation asks for.
//   envPrefix   {{env.X}} reads the variable <envPrefix>X of .env: with "APAC_", {{env.OSR_CLIENT_ID}} is APAC_OSR_CLIENT_ID. Every environment can sign in with
//               its own client, and an environment with a prefix NEVER falls back to the unprefixed variables (another environment's secret is not sent here).
//               Without envPrefix {{env.X}} reads X (the SAT client).
//   production  true: a run needs the environment key as a confirmation (viewer: type it, CLI: --confirm-env <key>); the MCP server cannot start such a run.
//               Default: true when the key contains "prod".
//   vars / headers   config variables ({{config.x}}, `when`) and headers sent with EVERY request (X-Lonestar-Cmid).

/** Is a run in this environment a run against production? The `production` flag of the environment wins over the name. */
export function isProduction(envName, config = {}) {
  const flag = config.environments?.[envName]?.production;
  return typeof flag === 'boolean' ? flag : /prod/i.test(envName);
}

/** The variables {{env.X}} reads in an environment: process.env, or only the variables that start with the environment's envPrefix (prefix removed). */
export function envFor(envCfg = {}, source = process.env) {
  const prefix = envCfg?.envPrefix;
  if (!prefix) return source;
  return Object.fromEntries(Object.entries(source).filter(([name]) => name.startsWith(prefix)).map(([name, value]) => [name.slice(prefix.length), value]));
}

/** The name people know the environment by (its label, else its key). */
export const labelOf = (envName, envCfg = {}) => envCfg?.label || envName;

/**
 * Is the tenant of an environment CM enabled? true / false from `vars.cmEnabled` (the user's list, 2026-12-07: SAT, UAT S51, APAC, EMEA, AMER = CM; UAT S42 = Non CM),
 * null when the environment does not say. A CM tenant gets X-Lonestar-Cmid on every request and runs the CM cases; a Non CM tenant gets neither (see src/when.js).
 * The viewer, the reports and the CLI show it as "CM On" / "CM Off".
 */
export function cmEnabledOf(envCfg = {}) {
  const v = envCfg?.vars?.cmEnabled;
  return v === undefined || v === null ? null : String(v) === 'true';
}

/** The text form of the flag for the console and the reports: "CM On", "CM Off", or "" when unknown. */
export const cmText = (cm) => (cm === true ? 'CM On' : cm === false ? 'CM Off' : '');

/** The message of a refused production run (one wording for the CLI, the viewer and the MCP server). */
export const productionRefusal = (envName) =>
  `"${envName}" is a production environment: a run creates, edits and deletes data there. Confirm with --confirm-env ${envName} (the viewer asks you to type the name).`;
