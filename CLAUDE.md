# OSR External APIs Automation

Declarative API test suite. Each API is one JSON file in `apis/`; the engine in `src/` runs them all as one ordered suite with shared variables.
Full reference: README.md. How the APIs really behave: docs/api-notes.md. Root causes behind the failing tests: docs/api-issues.md.

## Layout
- `apis/*.json` - one API per file (tests, auth, assertions). Files starting with `_` are ignored. `reporting-entities.json`, `financial-periods.json` and `bulk-journals.json` are the reference examples.
- `config/config.json` - environments, default env, timeouts, retries, `tokenRefresh`, `reportsKeep`. `.env` (git-ignored, copy `.env.example`) - secrets, used as `{{env.NAME}}`.
- `src/` - engine. `runner.js` suite, `execute.js` one request, `assertions.js`, `jsonpath.js`, `template.js`, `validate.js` (structure + lint), `redact.js`, `reporter.js`, `runs.js`, `issues.js`, `export.js` (shareable HTML/CSV of a run), `control.js` (pause/stop via control.json), `names.js` (run names), `viewer-api.js` (what the viewer can do: plan, start, control, rename, API details), `cli.js`, `mcp-server.js`, `ui-server.js`.
- `ui/index.html` - run viewer (`npm run ui`), one file, no dependencies: Runs tab, APIs tab, New run panel (full run / selected APIs, scenario, name), Pause / Stop / rename. Test it against a stub API, never against the real environment.
- `test/engine.test.js` - engine self-tests (`npm run selftest`).
- `.claude/skills/` - `add-api`, `probe-api`, `run-suite`, `review-suite`. `.mcp.json` registers the `api-automation` MCP server.

## Workflow
The user supplies APIs one at a time (curl + sample response). For each: `add-api` skill -> `probe-api` for unknown behaviour -> write/extend `apis/<slug>.json`
-> `npm run validate` (fix errors AND warnings) -> run that API (its `dependsOn` APIs run first) -> read failures with the viewer or `get_test_result` -> tighten assertions
-> report what passed, what is a defect, what is unclear. **Do not start the full suite on your own** (see the first rule).

## Rules
- **Do not run the long full suite every time** (the user's latest instruction; it replaces the earlier "run all the APIs every time"). A full run takes 12-15 minutes. Verify a change with the SHORTEST run that proves it: `npm run validate`, `npm run selftest` for `src/`, and only the API you touched (`--api`, `run_api`; its `dependsOn` APIs run first, 2-4 minutes), or a direct probe. Run the whole suite (`npm test` / `run_suite`) ONLY when the user asks for it. Say in the report which run you did and that the other APIs were not re-run.
- Never put secrets, tokens or real customer data in `apis/*.json`, `config/config.json` or reports; use `{{env.X}}`.
- Never weaken an assertion to turn a run green and never hide a failure: there is NO "known issue" status. A genuine API defect keeps its strict assertion and fails in every run until the API is fixed; document the root cause with `"issue": "<text>"` on the test (reuse the exact wording of existing ones so `npm run issues` groups them). Distinguish: test defect (fix the test), API defect (stays failing, with `issue`), unclear (ask the user, `skip` with the reason).
- Do not modify `src/` to make one API pass; extend the engine only for genuinely new capabilities, add a self-test, and document them in README.md and the `add-api` skill. Run `npm run selftest` after any change in `src/`.
- Never delete data that later APIs rely on: default accounts `Rounding differences` and `suspense`, and the kept accounts `api-tests-acc0`, `acc1`, `acc2`. Delete tests only target throw-away items they created.
- A journal entry `description` is stored as the account NAME: in tests use the account's own name as the description (except in tests that check the renaming).
- Every write (create/update/delete) is followed by a read that verifies it. Journal entries should sum to 0 (an unbalanced create is balanced through the `suspense` account; an edit is rejected).
- Don't run against `prod` or send mutating requests to shared environments unless the user asks. The suite creates, edits and deletes data; a full run takes 10-15 minutes.
- Use the Write/Edit tools for files with regular expressions or backslashes (shell here-documents corrupt them).

## Commands
`node src/cli.js run --api "<name>"` (one API, its dependencies first - the normal check), `npm test` (the whole suite, 12-15 minutes - only when the user asks), `npm run validate`, `npm run ui`, `npm run selftest`, `npm run runs`, `npm run summary`, `npm run issues`, `npm run list`, `npm run export` (share a run: one HTML file with all details, `--format csv|all`), `node src/cli.js run --scenario positive|negative --deps setup --name "..."`, `node src/cli.js control pause|resume|stop`.
