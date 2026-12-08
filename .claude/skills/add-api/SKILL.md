---
name: add-api
description: Add a new API (or new tests for an existing API) to the automation suite from the details the user provides - a curl command, sample request/response, Swagger/OpenAPI snippet or documentation. Use whenever the user shares an API, says "add this API", or describes a new scenario to cover (create, get, update, delete, bulk, negative cases).
---

# Add an API to the suite

Turn what the user gives you (curl + sample response) into `apis/<slug>.json`, verify it against the real API, and report honestly:
what passes, what is an API defect, what is unclear. The user supplies APIs one at a time.

## 0. Before writing anything
1. `list_apis` / `node src/cli.js list` - what exists. `get_api` on the most similar API and **copy its conventions** (naming, structure, negative cases).
2. Read `docs/api-notes.md` (how the platform really behaves) and `docs/api-issues.md` (root causes of the currently failing tests, with the exact `issue` wording to reuse).
3. Read the curl: a `curl --data ''` without `--request` exported from Postman is usually a GET. Header/auth/host differences from the other APIs matter (another host = another environment).

## 1. Gather what you need
Method, path, path/query params, headers (e.g. `X-Lonestar-Cmid` only where needed), body, auth, expected status and response shape, and which values depend on other APIs.
Ask the user ONLY for what blocks the test (unknown auth, no sample body, credentials). Never invent credentials, tokens or ids.
Secrets are `{{env.NAME}}` + an empty entry in `.env.example`; tell the user which variables to set.

## 2. Plan where it fits
* **Position in the flow**: `order` (lower runs first) and `dependsOn` (every API whose variables you use - validate fails otherwise; a dependency must have a lower `order`).
* **Values from other APIs** come from `{{vars.x}}`: ids and objects from earlier `extract`, names/codes from `setVars`, the token from `{{vars.accessToken}}`.
  Request bodies should be assembled from real responses (classification names from Journal Classifications, account ids from Get accounts, the object to edit from Get journals), not hard-coded ids.
* **Dynamic data**: `setVars` generates a value ONCE (`"code": "x-{{$randomString}}"`) so request, assertions and later tests share it. A bare `{{$uuid}}`/`{{$randomString}}` generates a new value on every use.
* **Never destroy shared data** (see Rules). Create your own throw-away data for delete/edit tests.

## 3. Probe, then assert
If the real response/error text is unknown, follow the `probe-api` skill: write loose expectations, run the API once, read the actual responses (`get_test_result`), then tighten every assertion to the real behaviour.
Do not leave "any status" lists behind - `npm run validate` warns about them.

## 4. Test design (what a complete API looks like)
For each endpoint write, in flow order (create -> read -> update -> read -> delete -> read):
* **Positive**: status, content-type, key fields (`body`), exact values you sent (use `{{vars.x}}`), structure (`schema`), `maxTimeMs` (a limit that is only a warning when exceeded: slow is never a failure), `extract` ids for later steps.
* **Verify every write with a read** (GET after POST/PUT/DELETE): the created/changed values are present, the deleted ids are gone, the other items are untouched.
* **Negative**: no token (401 `Invalid token`, `"auth": "none"`), unknown id, malformed id, missing/blank/invalid required fields, wrong types, wrong shape (not a list), duplicate, boundary values. Assert the real status AND message text (`{"contains": "..."}`) - a bare 400 can come from an unrelated rule.
* **Get DC data read-backs** (`GET .../bulk/data`): assert that the required values are present (`notEmpty` on the filter match of the element, `containsAll`, `every`) and, after a delete, that the deleted value is gone (`length: 0` on its filter match). Never assert the length of the whole answer, a count of elements or a comparison of counts: the user does not want them.
* **Stateful/asynchronous APIs**: run validation (negative) tests BEFORE the successful create if success changes state so that later calls fail for a different reason; for 202/operation-id APIs add a `poll` GET (every 2000 ms, at most 100 polls (about 200 seconds) - the default - then the test FAILS: the rule of the suite, never go beyond it for a slow API; list every final status in `until` with `{ "in": [...] }`, e.g. Success and Completed; a status call that is a POST, e.g. `osr-template-update-result`, may poll too with `"readOnly": true` in `poll`).
* **Lists/bulk**: `containsAll` + `length` + `sum`; find one item with a filter `$[?(@.code=='x')]`; several items in one request; partial success (207); empty list; wrong shape.
* **Several actions on one endpoint (add / edit / delete / all-in-one):** create the objects the cases need ONCE at the start of the API in one request (12 nodes, 10 definitions...), keep their ids in variables and use a different object for every case, so the cases never depend on each other; follow EVERY write with a read; test the combined request (the response order and the 207 partial result) as its own case; probe in a CLEAN period (a probe that deleted or broke data of a throw-away period gives wrong answers later).
* **Releases:** when the user declares a run correct for a release of the API under test ("take these as the assertions for 2026.09" / "2026.11"), do NOT overwrite the normal `expect`: store the complete expect the run showed in `expectRelease["<release>"]` of each test that differs. A run uses it when it is judged by that **assertion set**: chosen in the New run **Assertions** dropdown (`--assertions 2026.11`), saved as the default ("Set as default", `config/defaults.json`), or the environment's `vars.release`; every other run keeps the strict one (see README, "Assertion sets"). A new release goes into `config.assertions.releases` so it appears in the dropdown (until its entries exist it judges like Standard). A new test gets its normal `expect` first; add the release entry only when a release run answered differently.
* **Scenarios and setup steps:** a test is positive when it expects a success status, negative when it expects 4xx/5xx (override with `scenario`). The viewer can run only the negative tests: it then also runs, as **setup steps**, every positive test that stores values (`extract`/`setVars`) or changes data (POST/PUT/PATCH/DELETE) - pure GET verifications are skipped. So write a negative test so that it depends only on variables and data created by such tests (a "duplicate" test needs the create to be a write; an "already deleted" test needs the delete to be a write), never on a verification read.
* **Prerequisite APIs run only the setup steps that are needed** (`--deps setup`, the viewer; `neededSetupSteps` in `src/runner.js`): when your API `dependsOn` another one, that API runs only the positive steps whose stored variables (`extract`/`setVars`) a later step reads (also through `api.setVars`, `auth`, headers), so a read-back or a value nobody uses never runs as a setup step. If your API uses data or a state a prerequisite creates WITHOUT reading a variable of it (an account used by its literal name, a financial period that must exist), mark that step in the prerequisite API with `"provides": "<what it leaves and who uses it>"` - otherwise it is left out of a setup-only run and your tests fail. Check with `planRun` / the New run panel which steps the run keeps.
* **Critical steps:** a positive step that EVERY later test depends on (creating the reporting entity, the template entity, the financial period and polling its operation until Success) carries `"critical": "<why the flow cannot go on without it>"`. If it fails or errors the run ends right there (status `stopped`, `meta.criticalStop`, a failure, the rest not run). Do not put it on ordinary steps: a failing ordinary test must not hide the tests after it. `validate` warns when it sits on a negative or skipped test.
* **API versions:** the same operation can exist in several versions (`/v1/`, `/v2/`, `/v3/`, `/v4/` in the path: journals create v1 / v2 / v3, journal update, bulk journals v2 / v3 / v4, ...). When the user says lower (or higher) versions are available, write the SAME cases once per version (a create, an update, the negative cases) so every version is verified, and name each test so the version is visible ("V2 update of all four entries"). The version of a test is the `/v<N>/` segment of its `path` (or its `version` field when the path has none); New run (viewer: **API versions** = "Latest versions", always on, plus the optional "Including all the lower versions"; CLI: `--versions latest` or `--versions v1,v2`) limits a run: the viewer runs only the NEWEST version of every call by default, so a test of a lower version only runs when "Including all the lower versions" is ticked (tests of lower versions that store values or change data still run as setup steps). The newest version of a call is the highest version any test of the suite uses for the same method + path, when the call has several versions; a call with ONE version only (V1 alone: V1 is the first version, never "later") has just its default version, which is neither latest nor lower and runs in the latest-versions run and in the run with the lower versions alike (`versionRole` in src/versions.js: latest / lower / only). Like a negative run, a version-limited run keeps the tests of the other versions that store values or change data as **setup steps**, so create the data in a test (or setup test) and let each version's test read its own variables. Probe which versions exist before writing tests (a missing route answers 404 `Resource Not Found`; a route that exists answers 400 / 401 / 415 to an empty body). **Rule (the user's): where a call is tested at version N, versions 1 ... N-1 exist and must be covered.** `node src/cli.js lower-versions --api <name|file>` copies the tests that are safe to repeat (reads, rejected requests, updates with a constant body) to every lower version as real tests right after their source (`derivedFrom`, name `<source> [V1]`); creates and deletes are NOT copied (they collide with the data of their source): write those as their own self-contained tests per version. After generating, run the API once and adjust each copy's expectations to what the lower version really answers (strict, never loosened; a genuine defect keeps its `issue` text). When you change a source test, run the command again (it replaces the copies) or `--remove` first.
* **Names** state the expectation: "Create journal without name is rejected", "Get x of unknown id is denied (API returns 401, not 404)".

**Group tag:** every API carries the tag of its group next to its own tags (the groups are the tabs of the viewer's APIs view and the unit of a run, listed in `config.groups`): `reporting-entity-apis` = Reporting Entity APIs (everything so far), `template-entity-apis` = Template Entity APIs (`template-entities.json` and `te-*.json` exist since 2026-11-05, written from the Postman collection and copied from the reporting-entity APIs, not verified on the environment yet: their expectations are hypotheses until a first run; a new template-entity API is tagged `template-entity-apis` and calls `/template-entities/...`, depends on "Statutory Reporting - Template Entities" and uses its variables). The shared token API carries both tags. **Never tag a new API with the other group's tag to "reuse" it, and do not change an existing API of the other group**: each group is run on its own, and the two groups can run at the same time (`--group`, `--parallel`, "By group" in the viewer; two runs of the same group never run together). `npm run validate` warns about an API without a group tag (a group run would leave it out). A new group needs an entry in `config.groups` (`{tag, name}`) and its tag on the API files; tell the user. **Smoke Suite:** `apis/smoke.json` (RE) and `apis/te-smoke.json` (TE) hold ONE happy-path test per API operation in one flow (group `smoke`, `standalone`: only run on demand); when you add an API, copy its one main happy-path test (request and checks, `scenario: "positive"`, a description that names the source test) into both at the right place of the flow, after the tests that create the data it needs, and run `node src/cli.js run --group smoke` (or just the smoke API) to check. The reading of the template-entity Postman collection is in docs/api-notes.md ("Template entities vs reporting entities").

## 5. Definition format (essentials; full reference in README.md)
```json
{
  "name": "Statutory Reporting - Things", "tags": ["statutory-reporting", "reporting-entity-apis"], "order": 130,
  "dependsOn": ["Statutory Reporting - Financial Periods"],
  "auth": { "type": "bearer", "token": "{{vars.accessToken}}" },
  "setVars": { "thingName": "api-tests-thing-{{$randomString}}" },
  "tests": [
    { "name": "Create thing", "method": "POST", "path": "/statutory-reporting/v1/reporting-entities/{{vars.entityId}}/things",
      "body": { "name": "{{vars.thingName}}" },
      "expect": { "status": 201, "body": { "$.name": "{{vars.thingName}}", "$.id": { "type": "string", "notEmpty": true } } },
      "extract": { "thingId": "$.id" } },
    { "name": "Get things shows the created thing", "method": "GET", "path": "/statutory-reporting/v1/reporting-entities/{{vars.entityId}}/things", "retries": 1,
      "expect": { "status": 200, "body": { "$[?(@.id=='{{vars.thingId}}')].name": { "equals": ["{{vars.thingName}}"] } } } },
    { "name": "Create thing without auth token is rejected", "method": "POST", "path": "...", "auth": "none", "body": {},
      "expect": { "status": 401, "body": { "$.message": "Invalid token" } } }
  ]
}
```
Engine features to use: `setVars`, `extract` (`{path, pick}` to keep one item of a list; `pick: "random"` takes a random element, e.g. one random value of a reference list for the next request), `poll`, `$merge` (take an object from a GET, change fields, send it back: `"body": [{"$merge": ["{{vars.obj}}", {"name": "new"}]}]`),
filters in paths and in assertion keys, `bodyEmpty`, `bytes` + `bodyContains: [..markers..]` for a file download (PDF), `{{$randomDate}}` / `{{$randomBoolean}}` for typed values (a whole-string placeholder keeps its type: `{{$randomInt}}` is a number, write `{{$randomInt}}.25` for text, or cast a saved value with `{{vars.x|text}}`), rule operators (`containsAll`, `sum`, `every`, ...), header `null` to drop an inherited header, `scenario` override (normally inferred), `skip` with a reason, `when: {cmEnabled: true|false}` for a test that only applies to a tenant WITH / WITHOUT the client manager (without `X-Lonestar-Cmid` the first answers 401, the second works; write both), `retries: 1` on GETs only, `timeoutMs` for slow endpoints.

## 6. Write, validate, run, read
1. Create the file with `add_api` (validates structure) or the Write tool; extend with `add_test`. Use the Write/Edit tools, not shell here-documents, for anything with regexes or backslashes.
2. `npm run validate` - fix **all errors and warnings** (undefined `{{vars.x}}`, missing `dependsOn`, wrong order, operator typos, bad JSONPath, loose status lists).
3. While iterating, run only the new API (`run_api` / `node src/cli.js run --api "<name>"`): its `dependsOn` APIs run first automatically (the financial period alone waits ~45 s). **Do NOT start the full suite** (12-15 minutes) unless the user asks: the user's instruction is no long runs every time. The single-API run (plus `npm run validate`, and `npm run selftest` if you touched `src/`) is the verification; say in the report that the other APIs were not re-run.
4. For each non-green test decide, with evidence (`get_test_result`):
   * **test defect** (wrong assertion, URL, body, ordering) -> fix the test;
   * **API defect** (contradicts the user's rule or the sample, e.g. HTTP 500, wrong status, data not persisted) -> keep the assertion strict; the test fails in every run until the API is fixed. Add `"issue": "<text>"` (root cause, reuse the wording from `npm run issues`) so failures are grouped and reported;
   * **behaviour that is odd but consistent** (401 instead of 404, duplicates accepted) -> assert it as it is and say so in the test name;
   * **unclear** (works in the user's Postman but not here) -> keep it RUNNING and failing with an `issue` text (or probe it first with loose checks and tighten), and ask the user. **Never `skip` a test** (the user, 2026-12-05: every test runs, even if the run is slow).
5. When the API is done run `npm run selftest` if you touched `src/`, and regenerate the register when failures changed: `npm run issues -- --md --out docs/api-issues.md`.

## 7. Report to the user
Say: file created/changed, tests added (positive / negative), env vars to set, the result (passed / failed / errors), every API defect or surprise you found
(with the evidence), and what you need from them. Keep it short.

## Rules
* No secrets in definitions. Never weaken an assertion to get green. Never delete the default accounts (`Rounding differences`, `suspense`) or the kept accounts (`api-tests-acc0`, `acc1`, `acc2`).
* A journal entry `description` is stored as the account NAME: use the account's own name as the description unless the test is about renaming.
* Journal entries should sum to 0 (an unbalanced create is balanced through the `suspense` account, an edit is rejected); one account can appear only once per journal; the first call with a NEW account code returns an error although it persists the data (known defect) - do not retry it blindly, you would create duplicates.
* Expired tokens are refreshed automatically (`config.tokenRefresh`): never add tests or retries to work around token expiry.
* Retries only on idempotent GETs; never on POST/PUT/DELETE.
