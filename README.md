# OSR External APIs Automation

API test automation for the OneSource Statutory Reporting external APIs. **Every API is one JSON file** in `apis/`; the engine in `src/`
runs them all as one ordered suite that shares variables (token, entity id, financial period id, ...). No test code is needed.
Around the engine there are a CLI, a browser **run viewer**, an **MCP server** and **Claude skills** for adding APIs from a curl command.

```
curl + sample response  ->  add-api skill / add_api tool  ->  apis/<name>.json  ->  npm test  ->  npm run ui
```

## Quick start

```
npm install
copy .env.example .env        # fill in OSR_CLIENT_ID / OSR_CLIENT_SECRET (never commit .env)
npm run validate              # static checks of every definition, no requests
npm test                      # run the whole suite (sends REAL requests to the configured environment)
npm run ui                    # run viewer: http://127.0.0.1:4173
npm run selftest              # engine self-tests against a local stub API (no network)
```

Node 20.12+ (Node 24 recommended: it trusts the Windows certificate store, needed behind the corporate TLS proxy, see `src/tls.js`).

## Project layout

| Path | Purpose |
|---|---|
| `apis/*.json` | One API per file: tests, auth, assertions, variables. Files starting with `_` are ignored |
| `config/config.json` | Environments (`baseUrl`, `vars`), default environment, timeouts, retries, `tokenRefresh`, `reportsKeep`, `groups` (the tabs of the viewer's APIs view: `[{tag, name, standalone?}]`; `standalone: true` = runs on demand only, see the Smoke Suite) |
| `.env` | Secrets, referenced as `{{env.NAME}}` (git-ignored) |
| `src/` | Engine: `runner.js` (suite), `execute.js` (one request), `assertions.js`, `jsonpath.js`, `template.js`, `validate.js` (structure + lint), `redact.js`, `reporter.js`, `runs.js`, `issues.js`, `cli.js`, `mcp-server.js`, `ui-server.js` |
| `ui/index.html` | Run viewer (single file, no dependencies) |
| `test/engine.test.js` | Engine self-tests |
| `reports/<timestamp>/` | `results.json`, `junit.xml`, `report.html` per run; `reports/latest/` mirrors the newest |
| `docs/` | `api-notes.md` (how the APIs really behave), `api-issues.md` (the root causes behind the failing tests) |
| `.claude/skills/` | `add-api`, `probe-api`, `run-suite`, `review-suite` |
| `.mcp.json` | Registers the `api-automation` MCP server |

## How a run works

1. Definitions load sorted by `order` (then file name). `--api X` pulls in X's `dependsOn` APIs first (transitively), so any API can run on its own.
2. For each test, `{{...}}` placeholders resolve against the **shared variables**, the request is sent, assertions are checked, and `extract` stores values for every later test and API.
3. A 401 that says the token expired triggers the token-generation test again (`config.tokenRefresh`) and the request is resent.
   Transport failures (DNS, dropped connection, VPN/sleep blips) are retried with back-off (`settings.networkRetryDelaysMs`, default `[2000, 5000, 10000, 20000]`) and shown as `network retry xN`.
   Only safe repeats are made: a request that never left the machine (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, unreachable network, connect timeout) is retried for any method; after an ambiguous failure
   (`ECONNRESET`, closed socket, timeout) only `GET`/`HEAD` are retried, so a create/update/delete is never sent twice. HTTP error statuses are never retried this way - they are real results.
4. **Scope of a run.** `--scenario positive|negative|all` (default all) chooses which tests of the APIs you asked for run (no `--api` = the full run). The **pre-test** `config.tokenRefresh.api` (OSR Auth - Token Generation) is part of every run and runs first; if it fails the run ends at once with the reason (`Pre-test failed - ...`) instead of reporting hundreds of "Unresolved variable" errors. A **negative** run also executes the **setup steps** (marked `setup` in the results and shown with a *Setup* chip): the positive tests that store values or change data (create, update, delete), because a negative test such as "duplicate" or "already deleted" only means something after them; pure verification reads are skipped. `--deps full` (default) runs the APIs a chosen API depends on completely, `--deps setup` (what the viewer uses) runs only their value-producing steps, so one API does not drag its whole prerequisite chain along.
5. **Names.** Every run gets a name: `--name` or an automatic suggestion (`Full run · All scenarios · sat · 4 Nov 02:46`, `Accounts + Journals · Negative · sat · ...`), stored in `reports/<run>/run.json` and changeable at any time (viewer, `PATCH /api/runs/<id>`).
6. **Pause and stop.** The runner reads `reports/<run>/control.json` before every test (`pause`, `resume`, `stop`; written by the viewer, `node src/cli.js control ...` or the MCP tool `control_run`), so any run can be paused or stopped, however it was started. A request already on the wire finishes first; a polling test ends at its next poll. A stopped run keeps its results (status `stopped`, the tests that had not started are not run and are not failures); a paused run keeps its heartbeat and shows `paused`.
7. **While the run executes** the engine keeps `reports/<timestamp>/live.json` (status, done/total, the test running right now, counts; a heartbeat every 5 s) and a partial `results.json` (rewritten at most every 1.5 s) up to date, so the viewer can follow the run on the fly. A run whose heartbeat stopped shows as `interrupted`, a crashed one as `aborted`.
8. Results are written to `reports/<timestamp>/` (old runs beyond `reportsKeep` are pruned). Exit code: 0 green, 1 regressions, 2 usage/config error.
9. **API groups: one run per group, side by side.** The APIs belong to groups (`config.groups`: Reporting Entity APIs, Template Entity APIs; an API belongs to the group whose tag it carries). `--group <tag|name>` runs one group as a run of its own (named after the group, e.g. `Template Entity APIs · All scenarios · sat · 5 Nov 14:25`; the token pre-test runs first, as always). **Runs of different groups can execute at the same time**: every run is its own process with its own variables and its own `reports/<run>/` folder, so their variables and results never mix, and each one is paused, stopped, renamed and exported on its own. Two runs that touch the same group never execute together (they would work on the same data): the second start is refused with HTTP 409 and the name of the run in the way; a full run touches every group. Which groups a run touches is saved in its results (`meta.groups`, `meta.filters.group`). Start several groups at once with `--group A --group B` or `--parallel` (every group that has APIs; a group without APIs is skipped), `npm run test:parallel`, or **By group** in the viewer's New run panel. `reports/latest` is the run that finished last. `npm run validate` warns about an API that carries no group tag (a group run would leave it out). **10. Performance warnings (a warning, never a failure).** A test is also marked slow when it is over its own `expect.maxTimeMs` (`overLimit: {ms, limitMs}` in its result; the check shows amber with the text "over the limit (a warning, not a failure)"; the user's decision after a 10.6 s Create reporting entity). Besides that: A test that PASSES but took clearly longer than the last time it passed in the same environment gets `perf: {ms, previousMs, deltaMs, percent}` in its result, `summary.slower` counts them, and the run stays green. "Clearly" = more than `settings.performance.slowerPercent` (default 50) slower AND at least `minDeltaMs` (default 2000) slower, so a 200 ms call that takes 400 ms is not flagged as noise; `settings.performance.enabled: false` switches it off. What it compares with is the last PASSING duration of every test, kept in `reports/baseline.json` (written when a run ends, rebuilt from the saved runs when the file is missing, `node src/cli.js baseline`); a test that fails is never a warning. It shows as an amber **Slower** badge on the test, a count on the API tab and card, a **Slower** tile, note and status filter in the viewer, a line in the CLI (also with `--quiet`) and a column in the CSV export; the MCP tools `run_api` / `run_suite` list them as `slowerThanBefore`. Two groups running at the same time share the server and can make each other slower than a solo run.

Both groups use the same account (`.env`) and the same environment. Two simultaneous runs have only been tested against the stub API, not yet against SAT; if a second token ever invalidates the first, the engine's token refresh asks for a new one and the run goes on.

Test statuses: `passed`, `failed`, `error` (the request did not complete or a variable was missing) and `skipped`. **A failure is always a failure, in every run.** There is no "known issue" category and nothing is downgraded:
a defect that is still there turns the next run red again, so it can never hide. The optional `issue` text of a test only documents the root cause (listed in `docs/api-issues.md`); it never changes the status.

## CLI

```
node src/cli.js run [--api <name>]... [--tag <t>]... [--test <text>] [--scenario all|positive|negative] [--deps full|setup] [--name <text>]
                    [--env <name> [--confirm-env <name>]] [--bail] [--quiet] [--out <dir>] [--no-report]
node src/cli.js run --group <tag|name>      one API group as a run of its own (e.g. template-entity-apis)
node src/cli.js run --group A --group B     several groups: each its own run, all at the same time (also: --parallel = every group that has APIs, npm run test:parallel)
node src/cli.js list                    APIs and their tests
node src/cli.js validate [--strict]     structure + cross-file lint (undefined variables, run order, typos, bad JSONPath, missing env vars)
node src/cli.js control pause|resume|stop [--run <id>]   pause / resume / stop the run that is executing (any run, also one started from the viewer); default: the running one
node src/cli.js runs                    previous runs
node src/cli.js summary [--run <id>]    every failure and error of a run with its documented root cause (default: latest)
node src/cli.js issues [--md] [--out f] the API issues register: failing tests grouped by documented root cause
node src/cli.js export [--run <id>] [--format html|csv|all] [--out <file|folder>]   export a finished run to share it (default: latest, html, folder exports/)
node src/cli.js prune --keep <n>        delete old run folders
node src/cli.js baseline [--env <name>]  rebuild what "slower than the previous run" compares with, from the saved runs (every run keeps it up to date by itself)
```

Environment overrides (used by the self-tests and CI): `API_APIS_DIR`, `API_CONFIG_FILE`, `API_REPORTS_DIR`, `API_ENV_FILE`, `API_ENV`.

## Definition reference

### API file
| Field | Meaning |
|---|---|
| `name`, `description`, `tags` | Identity and filters (`--tag`). Every API of a **group** carries the group tag: `reporting-entity-apis` = "Reporting Entity APIs" (every API so far), `template-entity-apis` = "Template Entity APIs" (`template-entities.json` + `te-*.json`: 20 APIs written from the Postman collection and the reporting-entity tests, **not verified on the environment yet**, see docs/api-notes.md); the shared token API carries both tags. `node src/cli.js run --group reporting-entity-apis` runs a group (see "How a run works", point 9: groups can run side by side). The groups are listed in `config.groups`: the viewer shows each group as a **module**: one main tab per group (see "Modules, API tabs and scenario tabs" in the viewer section), a module without APIs is a blank tab that names the next run step, and the step number of an API is its place in the whole run order. A new group = a new entry in `config.groups` + its tag on the API files |
| `order` | Run order, lower first (default 1000) |
| `dependsOn` | API names that must run first; pulled in automatically. `validate` rejects a dependency that would run after the API |
| `baseUrl` / `baseUrls{env}` | Base URL; falls back to `config.environments[env].baseUrl` |
| `auth` | `"none"`, `bearer {token}`, `basic {username,password}`, `apikey {name,value,in}`, `oauth2_client_credentials {tokenUrl,clientId,clientSecret,scope}` |
| `headers`, `query` | Defaults for every test. A test header set to `null` drops an inherited one |
| `setVars` | Globals generated once when the API starts (entries resolve in order) |
| `timeoutMs`, `retries` | Defaults for the tests |

### Test
| Field | Meaning |
|---|---|
| `name`, `description` | Names must be unique within the file |
| `method`, `path` (or absolute `url`), `query`, `headers` | The request |
| `body` / `form` / `rawBody` | JSON body, urlencoded body, raw text |
| `expect` | `status` (number or list), `maxTimeMs` (a time limit for the answer: exceeding it is a **performance warning**, never a failure - the test keeps the status of its other checks, shows "Slow" and counts in `summary.slower`), `headers`, `body {"$.path": value-or-rule}`, `bodyContains` (text or a list of texts), `bodyEmpty`, `bytes` (size of the body in bytes: a number or a rule such as `{"gt": 1000}`, for downloads), `schema` (JSON Schema) |
| `extract` | `{ var: "$.path" \| "header:Name" \| "status" \| {path, pick} }` stored for all later tests and APIs; `pick` is the index to keep from a list result or `"random"` for a random element of the list (take one random value of a reference list and use it in the next request) |
| `setVars` | Values generated once before the request (`{{$uuid}}`, `{{$randomString}}`, ...) and shared like extracted ones |
| `poll` | GET (or a POST that only reads, e.g. a status query: add `"readOnly": true`): `{until:{"$.status":"Success"}, abortOn?, intervalMs:2000, maxAttempts:50}` repeats the request until `until` holds, then checks `expect`. `until` / `abortOn` take the same rules as `expect` (`{ "in": ["Success", "Completed"] }` for several final statuses). **The rule of the suite (confirmed by the user): poll every 2 seconds (the time the request itself took is part of the 2 seconds), at most 50 times (about 100 seconds), and the test FAILS when the condition is still not met** (while a test polls, the live bar of the viewer shows `poll N / 50`: the run is waiting, not stuck) (it was 30 until 2026-11-05: the user raised it because reports and template updates can take many minutes) - a stop (Stop button) takes effect at the next poll; an API that is slower than before is a performance warning (see "How a run works", point 10) |
| `scenario` | `positive` / `negative`; inferred (a test expecting a status >= 400 is negative). The viewer separates them |
| `issue` | Documents the root cause of an API defect this test exposes (a text, used to group failures in `docs/api-issues.md`). Documentation only: the assertion stays strict and the test keeps failing until the API is fixed |
| `skip` | `true` or the reason (e.g. blocked by another defect) |
| `when` | `{ "cmEnabled": true }`: the test only applies to an environment whose config var has that value (compared as text); in the others it is not part of the run at all (not in the plan, not in the counts, not shown as skipped). A var the environment does not define never matches (`validate` warns). Used for what depends on the KIND of tenant: a call without `X-Lonestar-Cmid` is refused with 401 on a tenant WITH the client manager (`cmEnabled: true`, SAT today) and works on a tenant WITHOUT it (`cmEnabled: false`); the suite has one test for each kind |
| `retries`, `timeoutMs` | Per test. Never retry POST/PUT/DELETE |
| `auth` | Override the API auth, or `"none"` |

### Variables and templates
`{{vars.x}}` (shared, from `extract`/`setVars`), `{{env.NAME}}` (from `.env`), `{{config.x}}` (the environment's `vars`), and
`{{$uuid}} {{$timestamp}} {{$isoDate}} {{$randomInt}} {{$randomString}} {{$randomDate}} {{$randomBoolean}} {{$badGuid}}` (`$randomDate` = a real date as text `YYYY-MM-DD` between 2000 and 2040, `$randomBoolean` = the text `true` or `false`; a whole-string placeholder keeps its type, so `{{$randomInt}}` is a NUMBER: write `{{$randomInt}}.25` when the API needs text, or cast it: `{{vars.digits|text}}` is the value as TEXT even when the placeholder is the whole string (an extracted number 1 becomes "1"); (`$badGuid` = a GUID-shaped id with one invalid character, for realistic "malformed id" tests; a new value on every use - use `setVars` when a value must be the same in several places).
A value that is exactly one placeholder keeps its type (numbers stay numbers, lists stay lists). Placeholders also work inside `expect.body` keys.
`{"$merge": ["{{vars.obj}}", {"name": "new"}]}` copies a saved object and overrides some fields: the "take the object from a GET, change fields, send it back" pattern.

### JSONPath and rules
Paths: `$.a.b`, `[0]`, `[-1]`, `[*]`, `.*`, and the filter `$[?(@.code=='x')]` (always a list; add `.field`, e.g. `$[?(@.id=='{{vars.id}}')].name`).
A rule is a literal (exact match) or an object of operators:
`equals notEquals type exists contains containsAll notContains matches gt gte lt lte length sum minLength maxLength in notEmpty every`
(`type`: string, number, integer, boolean, array, object, null; `sum` totals a list of numbers, e.g. entries must balance to 0; `every` applies a rule to each item).

### Config
```json
{ "defaultEnv": "sat",
  "settings": { "timeoutMs": 30000, "retries": 0, "bail": false, "delayBetweenTestsMs": 0, "reportsKeep": 40, "reportBodyLimit": 200000, "networkRetryDelaysMs": [2000, 5000, 10000, 20000] },
  "tokenRefresh": { "api": "OSR Auth - Token Generation", "test": "Generate token with valid client credentials" },
  "environments": { "sat": { "baseUrl": "https://api-cloud-sat.onesourcetax.com", "vars": { "cmid": "1" }, "headers": { "X-Lonestar-Cmid": "{{config.cmid}}" } } } }
```
* **Credentials** are only in `.env` (git-ignored): `OSR_CLIENT_ID`, `OSR_CLIENT_SECRET`, `OSR_SCOPE`, used by the token API as `{{env.X}}`; both API groups share that one token API, so changing the account is a change of `.env` and nothing else. **Every environment can sign in with its own client**: `environments.<env>.envPrefix` (e.g. `"APAC_"`) makes `{{env.OSR_CLIENT_ID}}` read `APAC_OSR_CLIENT_ID` (see `.env.example`) and never falls back to the SAT client; `npm run validate` warns about a missing one.
* **Smoke Suite** (`apis/smoke.json` = Reporting Entity APIs, `apis/te-smoke.json` = Template Entity APIs; group `smoke` with `standalone: true`): ONE flow per entity kind with ONE test for every API operation (entity, financial period and its operation status, accounts, categories, assignments, journal classifications, journals, bulk journals, journal update and delete, template versions, DC data, reporting structure, entity definitions, sources, reports, comparative periods, table rows, page lists, regional settings, template update; the template entity flow starts with the published templates and ends with the publish). No extra scenarios: every test is `positive` and copies the request and the checks of the regression test it names in its description, without the checks that need data the flow does not create. Run it with `node src/cli.js run --group smoke` (or `--tag smoke`, or `--api "Smoke - Reporting Entity APIs"`), or in the viewer: New run > By group > Smoke Suite. A `standalone` group is left out of the full run, of the group runs and of `--parallel`, and the viewer does not tick it by default. The smoke files are ordinary definitions: when a new API is added, add its one test to both. A defect that fails in the regression suite fails here too (the same strict checks and the same `issue` text).
* **Environments** (`environments.<key>`): `baseUrl`, `label` (shown in the viewer, e.g. `APAC (Q10)`), `envPrefix` (its own login client), `production` (true: a run needs the key as a confirmation; default: the key contains `prod`), `vars` and `headers`. The **New run** panel of the viewer lists every environment under its label: choosing one switches the base URL, the login client and the tenant header of that run, and a production environment asks you to type its key. From a terminal: `--env apac --confirm-env apac`. The MCP server cannot start a production run. Registered now: `sat` (SAT (VMN)), `apac` (APAC (Q10)), `emea` (EMEA (FSX)) and `amer` (AMER (7TP)); the last three are production and start with the same variables as SAT (`vars.cmid` = "1", `vars.cmEnabled` = true, and the `X-Lonestar-Cmid` header: the user's rule, "take them from SAT for the first time, change a value later where a region differs"), so they run the same tests as SAT; change `environments.<key>.vars` when a region turns out to be different (for example `cmEnabled: false` for a tenant without the client manager).
* **`environments.<env>.headers`** are sent with EVERY request of that environment (values may use `{{config.x}}` / `{{env.X}}`; `npm run validate` checks them). Merge order, later wins and names are not case sensitive: environment, API `headers`, test `headers`; a value of `null` drops a header an earlier level set (the token API does that: the token endpoint is not a tenant call; a test can check a call without the header). Why it exists: the client used since 2026-11-05 belongs to a **"CM ON" tenant**: without `X-Lonestar-Cmid` SAT answers every call with `401 "ClientId is Missing. ClientId is a required for CM ON Tenants."`, with it the call works, and the VALUE selects the tenant whose data is seen (cmid 1 = the tenant of the Postman collections; the first client, which sent no header, saw another tenant with 221 published templates instead of 3,178). A client id in the body, in the query string or in another header does not satisfy SAT (probed).

## Run viewer (`npm run ui`)

Localhost only, one file with no dependencies. Two top-level tabs: **Runs** (history, results, live follow) and **APIs** (every API with its details), plus the **New run** button.

**Start a run (New run).** A side panel asks, in this order: *What to run* - **Full run** (default), **By group** (shown when `config.groups` exists: one row per group with its API and test counts; every group that can start is ticked, a group without APIs or with a run in progress is greyed out with a link to that run; tick two or more and the button becomes **Run 2 groups in parallel**: each group starts as its own run, named after its group, and all of them execute at the same time; a name typed in step 4 is put in front of each run's name) or **Select APIs** (searchable list with positive/negative counts); the **pre-test** OSR Auth - Token Generation is shown as a locked row because it always runs first. *Scenario* - **Positive**, **Negative** or **All** (default); Negative says how many setup steps it also runs. *Environment* - shown, a production-looking environment must be confirmed by typing its name. *Run name* - an automatic suggestion (`Accounts + Journals · Negative · sat · 4 Nov 02:46`) that you can edit. The footer shows the number of tests, the setup steps, an estimate from earlier runs and the APIs in the order they will run (APIs that only provide data for the chosen ones run just their setup steps). **Run** starts the run in its own process and opens it live. One run per API group at a time (runs of different groups execute side by side and each shows in the run list with its own progress; **New run** stays available while a group is free); the viewer only starts runs when it listens on localhost, and the start/control requests are refused unless they come from the viewer page itself.
**While a run executes:** **Pause** (becomes **Resume**) and **Stop** in the live bar. They act between two tests (a request already on the wire finishes first; a polling test stops at its next poll). Stop asks for confirmation; if the run does not react within 20 s a **Force stop** appears. A stopped run keeps its results and shows *Stopped by the user after X of Y tests*; a failed pre-test shows *Aborted* with the reason. Click the pencil next to a run's name (header or run list) to **rename** it. **Delete runs you do not need:** the trash button of a run in the run list, the **Delete** button in the header of the open run, or the trash button at the top of the list to **choose several runs** (tick them, *Choose all*, *Delete N*; Esc leaves the mode). A confirmation names what goes; a run that is running or paused cannot be chosen (stop it first), and the server refuses it too. Deleting removes the run's folder under `reports/` for good (use *Export HTML* first to keep a copy), refreshes `reports/latest` when the newest run goes, and makes "slower than the previous run" forget the deleted runs. Only folders the suite created (timestamp names) are ever touched; the API is `POST /api/runs/delete {"ids": [...]}` (at most 500, answers `{deleted, skipped:[{id, reason}]}`). Steps that ran only because other tests need their data carry a **Setup** chip.
**APIs tab:** every API in flow order with its step number, PRE-TEST badge, positive/negative mix and last results; search and filters (with root causes, has skipped, tag). Select one for its description, dependencies (runs after / used by), counts and a table of its tests (method, path, scenario, expected status, last result with a link to that run, flags such as poll, retries, skip, root cause, extracted variables), **View definition (JSON)** (exactly as stored, with Copy) and **Run this API** (opens the New run panel with it selected). **Modules, API tabs and scenario tabs (Runs and APIs, three levels).** The two views are organised the same way. **Level 1, the module tabs** (one per group of `config.groups`: Reporting Entity APIs, Template Entity APIs; each counts the APIs of the module, the shared token not counted; there is no "all" tab, the modules are kept apart and a link or a refresh brings you back to the same module): choosing one narrows everything below, the counters, the ring and the tiles to that module. **Level 2, the API tabs**: one tab per API of the module, in run order (Runs: an **Overview** tab first, with the summary and the API cards; each tab shows a dot - running, passing, failing - and the number of failing tests; an API that is planned but has not started is a dimmed tab. APIs view: the tabs of the filtered APIs, with the dot and the failing count of their last results; the search box and filters sit above them). **Level 3, the scenario tabs** of the selected API: **Positive**, **Negative**, **All** with their counts (Runs: passed/total of the API in that run; APIs view: passed/total of the last results of each test); the tests below, the sample request and response, and the test details follow the chosen scenario, and the scenario stays selected while you move from one API tab to the next. Opening a run of a single group lands on that group's module tab. **Sample request and response:** every API shows, under its tiles, the latest REAL request and response of one of its tests (default: the first positive test; pick another in the selector, or open a test row and click "Show sample request and response"), taken from the newest 12 runs that executed it (secrets masked as `***`, bodies shortened to 8,000 characters); a test that no recent run executed shows the request template of its definition. The data comes from `GET /api/apis/<file>/samples`; the newest runs are indexed in the background when the viewer starts.

The scenario tabs are **All, Positive, Negative** (All first) and every run opens on **All**. A tab with nothing to show is not drawn: a module (Reporting Entity / Template Entity) with no API in the run, and a scenario tab whose count is 0 (it appears as soon as its first test has finished); if the chosen one is such a tab, the first that has something opens. A run never depends on the browser: it is its own process, so closing the page or working in another tab does not touch it. A page in the background asks for the run list every 15 s and shows the progress in the **browser tab title** (`▶ 61% · 70% Running`, then `✔ Run finished` / `✖ Run finished: N failing` until you look at the tab again); when you come back the page catches up at once. While a run executes the live bar counts the **whole run** (every module and scenario) and says so; the ring and the tiles count the selected tab (Positive 3/6 is "positive done"), and the whole-run figure is repeated under the ring whenever the two differ, so the two percentages never look contradictory (on the All tab of a single-module run they are the same number).

The first screen of a run is an **overview**: pass-rate ring, totals and **API cards** (flow step, pass/fail bar, first failure; nothing is expanded), so it stays usable with dozens of APIs; the ring, its caption and the Finished tile follow the selected tab (Positive / Negative / All) also WHILE the run executes: progress of that tab's planned tests (the plan holds positive / negative counts per API) and its pass rate so far, while the live bar above always shows the whole run; the page never scrolls, each pane does. Click a card for the **master-detail view**: the API's tests on the left, and on the right the selected test's Response, Request, Assertions (expected/actual) and Info (saved variables, retries, token refresh) with the full request/response. **Positive** shows the end-to-end flow as numbered steps, **Negative** the error cases. A failing test is always red and the run is red while any test fails; the optional `issue` text of a test (the root cause, see `docs/api-issues.md`) is shown as a quiet "Root cause" note above its tabs and never changes a status. **Failures by root cause** (overview, collapsed) groups the failing tests by that text; click a group to filter every API to those tests.
**Live execution:** start a run with `npm test` and watch it here: a LIVE bar (progress, elapsed time, "updated Ns ago", the test running right now, live counts), waiting placeholders for APIs not started yet, a spinner row for the running test, and a notice when it finishes. A new run is followed automatically when you are on the newest one, and opens on **Live responses**: every finished test, newest first, with time, API › test, method + path, HTTP status, duration and the response body (first ~400 characters; *Expand* for all of it, *Open in API view* to jump to the test), plus *Pause* and *Failures only*; the running test is the top row. After the run the same tab is **Responses** (all responses in run order). While a run executes the page asks the server every second (also when you look at another run, so the run list stays current); selection, filters and scroll position never jump. Runs whose engine was killed show as *Interrupted*, crashed ones as *Aborted*. The viewer cannot start or stop runs.
**Server health:** a viewer server started before the code changed (node does not reload itself) cannot deliver live data, so the page checks `/api/info` every 10 s and shows an amber banner "The viewer server is outdated - stop it and start it again with: npm run ui". When the server stops, a red "Disconnected - retrying..." badge appears and the page reconnects by itself, without a reload.
Keys: `/` search · `↑ ↓` / `j k` test · `[ ]` API · `1-4` tab · `Esc` back · `?` help. The URL always holds run, scenario, API, test, tab and the feed. Secrets are masked as `***` before anything is written to disk; bodies above `reportBodyLimit` are truncated (the viewer says so).
`npm run ui -- --port 4174 --no-open` changes the port / stops the browser from opening.

### Export and share a run
The viewer's top bar has **Export HTML** and **CSV** (shown for a finished run); the CLI does the same: `npm run export` (`-- --run <id> --format html|csv|all --out <file|folder>`, default: the latest finished run, HTML, folder `exports/`); MCP: `export_run`.
* **HTML** = ONE self-contained file that is the viewer itself with the run's data embedded: you see exactly what you see on screen (overview, Positive/Negative, status filters, search, every test's Response, Request, Assertions and Info with expected/actual, headers, root causes, the Responses feed) and nothing is cut off. It opens by double-click in any browser, works offline, needs no server and no installation, and can be e-mailed or put on a share (about 4-5 MB for a full run; zip it for mail). "Download JSON" in its top bar saves the raw `results.json`.
* **CSV** = one row per test (API, step, scenario, test, status, method, URL, HTTP status, duration, failed checks, error, root cause, request body, response body) for Excel; a cell is cut at 32 000 characters (the HTML has everything) and a leading `=` `+` `@` is neutralised so a sheet never evaluates API content.
* What is inside is exactly what the report already contained: tokens and secrets are masked as `***`; the OAuth `client_id` and scope string appear in the token request. Check the file before sending it outside the team.

## Claude integration

* **Skills** (`.claude/skills/`): `add-api` (curl + sample response -> definition), `probe-api` (learn the real behaviour first), `run-suite` (run + triage), `review-suite` (periodic audit).
* **MCP server** (`.mcp.json`, approve `api-automation` when Claude Code asks): `list_apis`, `get_api`, `validate_apis`, `add_api`, `add_test`, `remove_test`,
  `run_api`, `run_suite`, `run_status` (live progress), `list_runs`, `get_run`, `get_test_result` (full request/response of one test), `get_last_report`, `api_issues`, `export_run` (write the shareable HTML / CSV of a finished run).
  Run tools send real requests; pass `background: true` for runs longer than a minute (a full suite takes 10-15 minutes): they return the run id at once and `run_status` follows the execution.
  The server's instructions tell the model to probe first, validate after every change, and never weaken an assertion.

## Conventions that keep the suite trustworthy

* **Probe, then assert.** Unknown response? Write loose expectations, run once, read the real response (`get_test_result` or the viewer), then tighten. `validate` warns about leftover "any status" lists.
* **Never weaken an assertion to get green, and never hide a failure.** A genuine API defect keeps its strict assertion and fails in every run until the API is fixed (add an `issue` text to document the root cause); behaviour that is odd but accepted (e.g. 401 instead of 404) is asserted as it is and named so.
* **No secrets in definitions or reports.** Use `{{env.X}}`.
* **Data other APIs depend on is never deleted** (default accounts `Rounding differences` and `suspense`, plus `api-tests-acc0/1/2`). Delete tests only remove throw-away items they created.
* **Check every write with a read.** Create/update/delete tests are followed by a GET that verifies the change.
* **No long runs by default.** A full run takes 12-15 minutes, so changes are verified with the shortest run that proves them (`npm run validate`, `npm run selftest`, and only the API that was touched: `node src/cli.js run --api "<name>"`, its `dependsOn` APIs run first). The complete suite (`npm test`) runs when you ask for it.
* Do not run against `prod` or against shared environments without asking: the suite creates, edits and deletes data.

## Troubleshooting

* `unable to get local issuer certificate`: corporate proxy CA. Node 24.5+ is handled by `src/tls.js`; otherwise set `NODE_OPTIONS=--use-system-ca` or `NODE_EXTRA_CA_CERTS=<proxy-root.pem>`.
* `Unresolved variable {{env.X}}`: add `X` to `.env`. `Unresolved variable {{vars.x}}`: run the API that defines it (`dependsOn`) - `npm run validate` points at the missing link.
* A whole run turns red from the first test: check the token call (`OSR Auth - Token Generation`) and `.env`.
* `Port 4173 is in use`: `npm run ui -- --port 4174`.

## Binary responses (downloads)
A response whose Content-Type is a file type (PDF, image, audio, video, zip, octet-stream, office documents) is read as bytes, not text: `expect.bodyContains` can look for markers in it (`%PDF-`, `%%EOF`: the body is compared as latin1, one character per byte), `expect.bytes` checks its size, and the report keeps a summary (`{binary: true, bytes, contentType, startsWith}`) instead of unreadable text. See the "Reports" API for a PDF download.
