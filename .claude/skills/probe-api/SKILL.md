---
name: probe-api
description: Learn how an API really behaves before writing strict assertions - run an endpoint with loose expectations, read the real responses and error messages, then tighten. Use when a sample response is missing or incomplete, when error cases are unknown, when a call works in Postman but not in the suite, or when a result is surprising.
---

# Probe an API safely

Guessing expected statuses and messages produces tests that pass for the wrong reason (for example every request failing with the same unrelated error).
Probing replaces guesses with evidence. Everything here sends real requests: use throw-away data and never touch the kept accounts' content or the default accounts.

## Procedure
1. **Write the test with the real positive expectations you know** and, for the unknown error cases, a loose status list (`"status": [200, 400, 401, 404, 409, 422, 500]`). `npm run validate` will warn about the loose list - that is the reminder to tighten it.
2. **Run only that API** (`run_api`): its dependencies set up the data.
3. **Read the real responses**: `get_test_result` (MCP) or the viewer (`npm run ui`). Note status, message text, `statusCode` inside the body (it can differ from the HTTP status), headers, and whether the data changed (follow with a GET).
4. **Check side effects**: a "failed" call may still have persisted data (a journal with a new account code returns an error but creates the journal and the accounts). Always read the state after a failure.
5. **Vary one thing at a time** when behaviour is unclear (with/without a header, a field, a different id, a stale object) - a direct call script in the scratchpad is fine for quick experiments (`fetch` with a token from the token endpoint; reuse ids from `reports/latest/results.json`), keep it out of the project.
6. **Order matters**: after a state-changing success, later calls can fail for a different reason (e.g. "financial period must be in Ready state"). Put validation tests before the success, or give each its own data.
7. **Tighten every assertion** to the observed behaviour: exact status, `{"contains": "<message>"}`, and the state afterwards. Remove the loose list.
8. **Classify what you saw** before moving on:
   * matches the user's sample/rule -> normal assertion;
   * contradicts a rule the user stated (response must be empty, 404 expected) or is a server error (HTTP 500, NullReference) -> keep the assertion strict: it fails in every run until the API is fixed; document the root cause with an `issue` text;
   * odd but consistent and harmless (401 for an unknown id) -> assert as is, say so in the name, note it in `docs/api-notes.md`;
   * works for the user elsewhere -> ask them for the exact request/response (Postman console) and which environment it targets.

## Pitfalls seen in this project
* Postman exports `curl --data ''` for a GET; the host in a curl can be another environment (SAT vs EMEA).
* Variable keys in assertions need `{{vars.x}}` resolution (supported); `$..` and `[?(@.a>1)]` are not supported JSONPath.
* One request returns the same message for many different mistakes - always assert the message text.
* Shell here-documents corrupt backslashes and regexes: write files with the Write/Edit tools.
