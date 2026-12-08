---
name: review-suite
description: Audit the whole automation project for correctness and hygiene - definitions, engine, docs, secrets, recurring failures - and fix what is wrong. Use when the user asks to "review", "check everything", "clean up", "improve" the suite, before a hand-over, or after many APIs were added.
---

# Review the suite

Work through the checklist, fix what you can, and report the rest. Evidence for every finding.

## 1. Mechanical checks (run them, do not eyeball)
* `npm run validate -- --strict` - structure + lint: must be 0 errors and 0 warnings (undefined variables, run order, missing `dependsOn`, typos like `containsAl`, bad JSONPath, missing env vars, loose "any status" lists).
* `npm run selftest` - the engine self-tests (stub API, MCP server) must pass.
* `npm run issues` - the register of failing tests grouped by documented root cause: every group is a real defect that fails in every run. An `issue` text on a test that now passes must be removed; a failure without an `issue` text must be explained. Regenerate `docs/api-issues.md`: `npm run issues -- --md --out docs/api-issues.md`.
* `npm run summary` on the latest run - regressions and errors first.
* Secret scan: search `apis/`, `config/`, `docs/`, `reports/latest/` for the client secret, tokens, `Bearer ` values.

## 2. Definition hygiene
* Every write test has a read-back test; every positive flow has no-auth / unknown id / malformed id / invalid body negatives.
* Assertions assert real values (messages, ids, counts), not just status codes; negative tests assert the message text.
* No test relies on data another API deletes; delete tests only remove throw-away data; kept accounts (`api-tests-acc0/1/2`) and defaults (`Rounding differences`, `suspense`) are never deleted or renamed.
* No test carries `skip` (the user's rule of 2026-12-05: every test runs): a `skip` found in a definition is removed - the test runs, strict, and fails with an `issue` text if the API is wrong. `issue` texts are specific and reused verbatim for the same root cause. Nothing is downgraded or hidden: a failing test stays failing.
* `order`/`dependsOn` form the real flow; no API depends on variables created later; names are unique and descriptive; positive tests of an API are in flow order.
* Timeouts: slow endpoints have `timeoutMs`; retries only on GETs.

## 3. Engine and tooling
* Changes in `src/` come with a self-test and a README/skill update. No secret can reach `reports/` (`redact.js`); large bodies are limited.
* MCP tools match the CLI features (list/get/validate/add/run/run_status/runs/api_issues/get_test_result); `.mcp.json` works from the project folder.
* The run viewer loads the newest run, follows a running run live, handles old runs (missing fields) and a large run without page scrolling.

## 4. Docs
README.md (reference), CLAUDE.md (rules for Claude), skills, `docs/api-notes.md` (behaviours) and `docs/api-issues.md` must match the code. Update what drifted; delete what is obsolete.

## 5. Report
What was wrong (with evidence), what you fixed, what remains and why, and decisions only the user can take (e.g. which environment Postman uses, whether a surprising behaviour is intended).
