---
name: run-suite
description: Run the API automation suite (everything, one API, by tag or environment), then summarize the result and triage every non-green test. Use when the user asks to run, execute, regression-test, re-check or "see the status of" the APIs.
---

# Run the suite

**Do not run the long full suite every time** (the user's standing instruction; a full run takes 12-15 minutes). After a change run only what proves it: `npm run validate`, `npm run selftest` (for `src/`), and the API that was touched (`run_api` / `--api`; its `dependsOn` APIs run first). Start the complete suite only when the user asks for it ("run everything", "run the suite", a regression run) and then follow it with `run_status`. Always say which run you did and that the other APIs were not re-run.

Real requests are sent to the configured environment and the suite creates, edits and deletes data there. Run against `prod` only if the user explicitly asks (and warn first when POST/PUT/PATCH/DELETE tests exist).

## Run
Prefer the MCP tools `run_suite` / `run_api` (they return a digest); the CLI is equivalent:

```
npm test                                      # everything, default env (10-15 minutes)
node src/cli.js run --api "Journals"          # one API; its dependsOn APIs run first automatically
node src/cli.js run --group smoke             # the Smoke Suite: one flow, one test per API (RE and TE), about 85 tests; also --tag smoke
node src/cli.js run --tag accounts            # by tag (a tag selects APIs by name, so it also selects the smoke files that carry it)
node src/cli.js run --api "Journals" --scenario negative --deps setup   # only the error cases (+ the setup steps they need); prerequisites run only the setup steps that are needed (variables read later, or steps marked provides)
node src/cli.js control pause|resume|stop      # pause / stop the run that is executing (also from the viewer: Pause / Stop buttons)
node src/cli.js run --test "Create"           # only tests whose name contains the text (in the APIs you named)
node src/cli.js run --env uat --bail --quiet  # other environment, stop at first failure, only failures printed
```
**Scenario, pre-test, setup steps:** the token generation (pre-test) is part of every run and runs first; if it fails the run ends with `Pre-test failed - ...` (fix credentials / network, do not chase the other errors). `--scenario negative` also runs the *setup steps* (positive tests that store values or change data, marked `setup`): failures of setup steps are real failures of those tests and are shown with a Setup chip. Every run has a name (suggested automatically, `--name` to choose, changeable in the viewer). A user can start, pause, resume and stop runs from the viewer (New run, Pause, Stop); a **stopped** run has status `stopped` and is not green.
**Long runs (a full suite takes 12-15 minutes):** call `run_suite` / `run_api` with `background: true`; it returns the run id at once and keeps executing. Follow it with `run_status` (status, done/total, the test running now, regressions so far) and tell the user they can watch it live in the viewer (`npm run ui`, the run shows a live progress bar, the current test and results as they arrive). When `run_status` says `finished`, read the digest with `get_run`.
Before a long run: `npm run validate` (cheap, catches undefined variables and ordering mistakes). Exit code: 0 green, 1 regressions/errors, 2 usage/config problem.
A run writes `reports/<timestamp>/` (`results.json`, `junit.xml`, `report.html`) and mirrors it to `reports/latest/`. `npm run ui` opens the viewer.

## Read the result
Statuses: `passed`, `failed`, `error`, `skipped`. **A failure is a failure in every run** - there is no "known issue" downgrade, so a defect that is still there keeps the run red.
* **Green** = no `failed`, no `error`, no setup error. Skipped tests do not turn it red.
* A test with an `issue` text documents the root cause of a defect it exposes (see `npm run issues`); when it passes, the defect is fixed: tell the user and remove the text (regenerate `docs/api-issues.md`).
* Start with `get_run` / `node src/cli.js summary`, then `get_test_result` (API + test name) for the full request, response and expected/actual of one test.

## Triage every regression/error
Classify with evidence, do not guess:
| Class | Typical sign | Action |
|---|---|---|
| Setup / config | `Unresolved variable {{env.X}}`, no baseUrl, unknown environment | Tell the user the exact variable/setting |
| Dependency | `Unresolved variable {{vars.x}}` after an earlier failure | Fix the first failure; check `dependsOn` (`npm run validate`) |
| Network | timeout, DNS (`ENOTFOUND`), `ECONNRESET`, `unable to get local issuer certificate` | The engine already retries transport failures with back-off (`settings.networkRetryDelaysMs`, shown as `network retry xN`; writes are only repeated when the request never left the machine). If an error remains after the retries, the network/VPN was down: rerun once the connection is back and discard that run. A cascade of `Unresolved variable` errors right after such a failure has the same cause. Proxy CA problems: `src/tls.js`. A slow API (the financial period takes ~45 s, deletes ~12 s) may need `timeoutMs` |
| Token | whole run red from the first test, or 401 "Invalid token" everywhere | `.env` credentials; expired tokens refresh automatically |
| Test defect | assertion contradicts the documented/observed contract | Fix the test |
| API defect | API contradicts the contract (HTTP 500, wrong status, data not persisted) | Do NOT edit the test; it keeps failing; add/keep an `issue` text (reuse register wording) and report request, expected, actual |
| Flaky | passes on a rerun, timing-dependent | Say so; GETs may use `retries: 1`; never retry writes |
Never rerun repeatedly hoping for green and never loosen an assertion to get green.

## Report
Counts (passed / failed / errors / skipped), the report path, each failure with its class and evidence (group the failures by root cause), and what you need from the user. The viewer (`npm run ui`) shows everything with full request/response details.
**Sharing a run with other people:** `npm run export` (or MCP `export_run`, or the viewer's *Export HTML* button) writes ONE self-contained HTML file that looks exactly like the viewer, with every request/response, header, assertion and root cause embedded (opens offline by double-click), plus `--format csv` for Excel; default folder `exports/`. Give the user the file path. Secrets are already masked; mention that the OAuth client id and scope appear in the token request.
