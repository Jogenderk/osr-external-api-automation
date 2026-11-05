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
| `config/config.json` | Environments (`baseUrl`, `vars`), default environment, timeouts, retries, `tokenRefresh`, `reportsKeep`, `groups` (the tabs of the viewer's APIs view: `[{tag, name}]`) |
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

Test statuses: `passed`, `failed`, `error` (the request did not complete or a variable was missing) and `skipped`. **A failure is always a failure, in every run.** There is no "known issue" category and nothing is downgraded:
a defect that is still there turns the next run red again, so it can never hide. The optional `issue` text of a test only documents the root cause (listed in `docs/api-issues.md`); it never changes the status.

## CLI

```
node src/cli.js run [--api <name>]... [--tag <t>]... [--test <text>] [--scenario all|positive|negative] [--deps full|setup] [--name <text>]
                    [--env <name>] [--bail] [--quiet] [--out <dir>] [--no-report]
node src/cli.js list                    APIs and their tests
node src/cli.js validate [--strict]     structure + cross-file lint (undefined variables, run order, typos, bad JSONPath, missing env vars)
node src/cli.js control pause|resume|stop [--run <id>]   pause / resume / stop the run that is executing (any run, also one started from the viewer); default: the running one
node src/cli.js runs                    previous runs
node src/cli.js summary [--run <id>]    every failure and error of a run with its documented root cause (default: latest)
node src/cli.js issues [--md] [--out f] the API issues register: failing tests grouped by documented root cause
node src/cli.js export [--run <id>] [--format html|csv|all] [--out <file|folder>]   export a finished run to share it (default: latest, html, folder exports/)
node src/cli.js prune --keep <n>        delete old run folders
```

Environment overrides (used by the self-tests and CI): `API_APIS_DIR`, `API_CONFIG_FILE`, `API_REPORTS_DIR`, `API_ENV_FILE`, `API_ENV`.

## Definition reference

### API file
| Field | Meaning |
|---|---|
| `name`, `description`, `tags` | Identity and filters (`--tag`). Every API of a **group** carries the group tag: `reporting-entity-apis` = "Reporting Entity APIs" (every API so far, the token API included), `template-entity-apis` = "Template Entity APIs" (a blank group, its APIs follow); `node src/cli.js run --tag reporting-entity-apis` runs a group. The groups are listed in `config.groups`: the viewer's **APIs** view has the tabs **All APIs** (default), **Reporting Entity APIs** and **Template Entity APIs**, each with its count; a group without APIs is a blank tab that names the next run step; the step number of an API is its place in the whole run order. A new group = a new entry in `config.groups` + its tag on the API files |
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
| `expect` | `status` (number or list), `maxTimeMs`, `headers`, `body {"$.path": value-or-rule}`, `bodyContains` (text or a list of texts), `bodyEmpty`, `bytes` (size of the body in bytes: a number or a rule such as `{"gt": 1000}`, for downloads), `schema` (JSON Schema) |
| `extract` | `{ var: "$.path" \| "header:Name" \| "status" \| {path, pick} }` stored for all later tests and APIs; `pick` is the index to keep from a list result or `"random"` for a random element of the list (take one random value of a reference list and use it in the next request) |
| `setVars` | Values generated once before the request (`{{$uuid}}`, `{{$randomString}}`, ...) and shared like extracted ones |
| `poll` | GET (or a POST that only reads, e.g. a status query: add `"readOnly": true`): `{until:{"$.status":"Success"}, abortOn?, intervalMs:2000, maxAttempts:30}` repeats the request until `until` holds, then checks `expect` |
| `scenario` | `positive` / `negative`; inferred (a test expecting a status >= 400 is negative). The viewer separates them |
| `issue` | Documents the root cause of an API defect this test exposes (a text, used to group failures in `docs/api-issues.md`). Documentation only: the assertion stays strict and the test keeps failing until the API is fixed |
| `skip` | `true` or the reason (e.g. blocked by another defect) |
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
  "environments": { "sat": { "baseUrl": "https://api-cloud-sat.onesourcetax.com", "vars": { "cmid": "5" } } } }
```

## Run viewer (`npm run ui`)

Localhost only, one file with no dependencies. Two top-level tabs: **Runs** (history, results, live follow) and **APIs** (every API with its details), plus the **New run** button.

**Start a run (New run).** A side panel asks, in this order: *What to run* - **Full run** (default) or **Select APIs** (searchable list with positive/negative counts); the **pre-test** OSR Auth - Token Generation is shown as a locked row because it always runs first. *Scenario* - **Positive**, **Negative** or **All** (default); Negative says how many setup steps it also runs. *Environment* - shown, a production-looking environment must be confirmed by typing its name. *Run name* - an automatic suggestion (`Accounts + Journals · Negative · sat · 4 Nov 02:46`) that you can edit. The footer shows the number of tests, the setup steps, an estimate from earlier runs and the APIs in the order they will run (APIs that only provide data for the chosen ones run just their setup steps). **Run** starts the run in its own process and opens it live. Only one run at a time; the viewer only starts runs when it listens on localhost, and the start/control requests are refused unless they come from the viewer page itself.
**While a run executes:** **Pause** (becomes **Resume**) and **Stop** in the live bar. They act between two tests (a request already on the wire finishes first; a polling test stops at its next poll). Stop asks for confirmation; if the run does not react within 20 s a **Force stop** appears. A stopped run keeps its results and shows *Stopped by the user after X of Y tests*; a failed pre-test shows *Aborted* with the reason. Click the pencil next to a run's name (header or run list) to **rename** it. Steps that ran only because other tests need their data carry a **Setup** chip.
**APIs tab:** every API in flow order with its step number, PRE-TEST badge, positive/negative mix and last results; search and filters (with root causes, has skipped, tag). Select one for its description, dependencies (runs after / used by), counts and a table of its tests (method, path, scenario, expected status, last result with a link to that run, flags such as poll, retries, skip, root cause, extracted variables), **View definition (JSON)** (exactly as stored, with Copy) and **Run this API** (opens the New run panel with it selected). **Group tabs** (All APIs, Reporting Entity APIs, Template Entity APIs; from `config.groups`) sit above the API list AND above the API cards of a run: choosing one narrows the list, the cards, the counters, the ring and the tiles to the APIs of that group (the step number stays the place in the whole run order). **Sample request and response:** every API shows, under its tiles, the latest REAL request and response of one of its tests (default: the first positive test; pick another in the selector, or open a test row and click "Show sample request and response"), taken from the newest 12 runs that executed it (secrets masked as `***`, bodies shortened to 8,000 characters); a test that no recent run executed shows the request template of its definition. The data comes from `GET /api/apis/<file>/samples`; the newest runs are indexed in the background when the viewer starts.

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
