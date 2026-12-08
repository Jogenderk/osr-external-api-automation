# Release 2026.09 - expectations stored from the EMEA run of 2026-12-05

Source: run `2026-12-05T05-13-38-554Z` ("Full run · All scenarios · Latest versions · emea · 5 Dec 10:43", environment emea, stopped by the user after 1093 tests). The user's instruction (2026-12-05): every response and status code of that run is expected for release 2026.09; the Template Update APIs are left out for now.

Each test below has `expectRelease["2026.09"]` next to its normal `expect`. An environment whose `config.environments.<env>.vars.release` is "2026.09" (today: emea) judges the test by it; every other environment keeps the normal expect. A test of that run that passed has no entry (its normal expect already matches).

308 tests (294 from the run above; on 2026-12-08 14 were added and 2 changed, see the table below). Status = what the test normally expects -> what release 2026.09 answered; "dropped" = checks that cannot hold on that answer (the body is not what the normal expect looks for).

## Marked as expected by the user on 2026-12-08 (EMEA run `2026-12-08T01-43-34-440Z`, release 2026.09)

The user looked at failures of that run one by one (screenshots of the viewer) and declared the answer correct. APAC (`2026-12-06T15-19-47-862Z`), AMER (`2026-12-07T03-17-49-893Z`) and EMEA answer them the same way; replayed against the new entries, every one of those answers passes, except the status of the template-update validation tests (kept as a failure on purpose, see the last rows). The normal `expect` of these tests is unchanged (Standard keeps failing on them).

| test (file) | answer | user's reason |
|---|---|---|
| Create financial period with the same dates again is rejected (`financial-periods.json`) | 400 `{"StatusCode":400,"Message":"RollForward EndDate should be Greater than RollForward Start Date-Conflict\nConflict."}`; the entry checks the status, `$.StatusCode` and that `$.Message` contains the RollForward text. It replaces the 202 that EMEA answered on 5 Dec (that run's answer no longer holds) | "This is as expected" |
| Create with an empty list returns an empty result (`accounts.json`) | 400 `{}`; the same entry the template-entity twin already had | "User need to pass at least one account object, this is expected" |
| Update with an empty list is a no-op (`accounts.json`) | 400 `{}`; the same entry the template-entity twin already had | "this is also expected" |
| Delete with an empty list does nothing (API returns 200) (`accounts.json`) | 400 `{}`; the template-entity twin already had the status 400, this entry also checks the empty object | "this also expected" |
| Update regional settings with a blank dateFormat is rejected (`regional-settings.json`, and its twin in `te-regional-settings.json`, added) | 400 `{"message":"Please enter valid parameter DateFormat"}` (no `statusCode` key); the entry checks the status and that `$.message` contains that text. It replaces the 200 that EMEA answered on 5 Dec in the reporting-entity file | "this is expected, it should not allow blank" |
| Update without versionToUpdate / with versionToUpdate 0 / with a negative versionToUpdate / without reportingEntityId is a client error (`template-update.json` and the four twins in `te-template-update.json`, added; the twins also got the root cause text of the reporting-entity ones) | HTTP 500 `{"StatusCode":500,"Message":"versionToUpdate is mandatory and must be greater than zero."}` (reportingEntityId: `"EntityId is mandatory and cannot be empty."`). **The message is expected, the status code is not**: the entry keeps `status: [400, 422]` (the 500 stays a failure, documented as the root cause "Validation errors of the template update ... are answered with HTTP 500") and checks the message under the key the API really sends, `$.Message` (the normal expect looks for `$.message`) | "message expected but not status code" |
| Get the reporting entity / the template entity after the update: its latest template version is the updated one (`template-update.json`, `te-template-update.json`, added) | 200 `{"id": ..., "latestVersion": "35"}`: the version comes back as TEXT, the normal expect compares it with the number 35 (`expected 35, got "35"`). The entry is the same expect with `"$.latestVersion": "{{vars.templateUpdateVersion\|text}}"`. Note: the root cause text on the reporting-entity test (the update fails and the entity keeps its version) was written on the first tenant; the production runs read latestVersion "35" | "this is expected" |

## reporting-entities.json (4)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Create without auth token is rejected | 401 | 403 | 2 |
| Get without auth token is rejected | 401 | 403 | 2 |
| Get by unknown id is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get by id without auth token is rejected | 401 | 403 | 2 |

## financial-periods.json (11)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Create financial period without auth token is rejected | 401 | 403 | 2 |
| Create with endDate before startDate | 400 | 400 | 2 |
| Create for unknown reporting entity is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get operation status without auth token is rejected | 401 | 403 | 2 |
| Get financial periods without auth token is rejected | 401 | 403 | 2 |
| Get financial periods for unknown entity is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get financial periods for entity that has none returns 404 | 404 | 404 | 2 |
| Create financial period with the same dates again is rejected (changed 2026-12-08, see below) | 400 | 400 | 0 |
| Close financial period without auth token is rejected | 401 | 403 | 2 |
| Close unknown financial period id is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Close financial period of unknown entity is denied (API returns 401, not 404) | 401 | 404 | 2 |

## accounts.json (19)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get accounts without auth token is rejected | 401 | 403 | 2 |
| Create bulk accounts without auth token is rejected | 401 | 403 | 2 |
| Create the same accounts again is rejected (all 6 are duplicates) | 400 | 400 | 4 |
| Create account without name is rejected | 400 | 400 | 4 |
| Create account without code is rejected | 400 | 400 | 4 |
| Update without auth token is rejected | 401 | 403 | 2 |
| Update with a body that is not a list is a client error | 400/422 | 500 |  |
| Update accounts in unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Create with a body that is not a list is a client error | 400/422 | 500 |  |
| Create accounts in unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get accounts of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get accounts of unknown entity is denied (API returns 401, not 404) | 401 | 400 | 2 |
| Get accounts using a financial period of another entity is rejected | 400/401/403/404 | 200 |  |
| Delete an account that is already deleted is rejected | 400 | 400 | 3 |
| Delete an unknown account is rejected | 400 | 400 | 3 |
| Delete several accounts where one does not exist: the valid one is deleted, the unknown one is reported (HTTP 400) | 400 | 200 | 3 |
| Create with an empty list returns an empty result (added 2026-12-08, see below) | 201 | 400 | 2 |
| Update with an empty list is a no-op (added 2026-12-08, see below) | 200 | 400 | 3 |
| Delete with an empty list does nothing (API returns 200) (added 2026-12-08, see below) | 200 | 400 | 0 |

## categories.json (4)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get categories without auth token | 401 | 403 | 2 |
| Get categories of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get categories of unknown entity is denied (API returns 401, not 404) | 401 | 400 | 2 |
| Get categories using a financial period of another entity returns 404 | 404 | 404 | 2 |

## account-assignments.json (3)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get assignments without auth token | 401 | 403 | 2 |
| Get assignments of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get assignments using a financial period of another entity returns 404 | 404 | 404 | 2 |

## journal-classifications.json (3)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get journal classifications without auth token | 401 | 403 | 2 |
| Get journal classifications of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get journal classifications using a financial period of another entity returns 404 | 404 | 404 | 2 |

## journals.json (23)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Create journal without auth token | 401 | 403 | 2 |
| An unbalanced journal that already uses the suspense account is rejected | 400 | 201 | 2 |
| Create journal with unknown classification is rejected | 400 | 400 | 2 |
| Create journal without classification is rejected | 400 | 400 | 2 |
| Create journal with unknown entity code is rejected | 400 | 400 | 2 |
| Create journal without entity is rejected | 400 | 400 | 2 |
| Create journal with an entry without code is rejected | 400 | 500 | 2 |
| Create journal with the same account twice is rejected | 400 | 201 | 2 |
| Create journal with a non-numeric amount is rejected | 400 | 500 | 2 |
| Create journal without referenceId is rejected | 400 | 500 | 2 |
| Create journal with endingDate outside the financial period is rejected | 400 | 400 | 2 |
| Create journal with an invalid endingDate is rejected | 400 | 500 | 2 |
| Create journal in unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Create conversion journal without conversionAccountId is rejected | 400 | 400 | 2 |
| Create conversion journal with unknown conversionAccountId is rejected | 400 | 400 | 2 |
| Create conversion journal with malformed conversionAccountId is rejected | 400 | 500 | 2 |
| Create conversion journal with conversionRate 0 is rejected | 400/422 | 201 |  |
| Create conversion journal with a negative conversionRate is rejected | 400/422 | 201 |  |
| Create conversion journal with a non-numeric conversionRate is rejected | 400 | 500 | 2 |
| Create conversion journal without auth token | 401 | 403 | 2 |
| Get journals without auth token | 401 | 403 | 2 |
| Get journals of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get journals using a financial period of another entity is rejected | 400/401/403/404 | 200 |  |

## template-versions.json (2)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get template versions without auth token | 401 | 403 | 2 |
| Get template versions of unknown entity is denied (API returns 401, not 404) | 401 | 404 | 2 |

## bulk-journals.json (13)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Bulk create without auth token | 401 | 403 | 2 |
| Bulk create an unbalanced journal that already uses the suspense account is rejected | 400 | 200 |  |
| Bulk create with the same account twice in one journal is rejected | 400 | 200 |  |
| Bulk create command without parameters is a client error | 400/422 | 500 |  |
| Bulk create with a body that is not a list is rejected | 400 | 500 | 1 |
| Bulk edit with unbalanced entries is rejected | 400 | 200 |  |
| Bulk edit without auth token | 401 | 403 | 2 |
| Bulk edit: malformed conversion account is rejected | 400 | 500 | 1 |
| Bulk edit with a non-boolean yearToDate is rejected | 400 | 500 | 1 |
| Bulk delete with a malformed id is rejected | 400 | 500 | 1 |
| Bulk delete without auth token | 401 | 403 | 2 |
| All-in-one without auth token | 401 | 403 | 2 |
| Bulk create in unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |

## journal-scenarios.json (1)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Scenario 17: Same account twice in one journal is rejected | 400 | 201 | 2 |

## journal-update-delete.json (14)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Update without auth token is rejected | 401 | 403 | 2 |
| Enable currency conversion without a conversion account is rejected | 400 | 400 | 2 |
| Enable currency conversion with an unknown conversion account is rejected | 400 | 400 | 2 |
| Enable currency conversion with a malformed conversion account is rejected | 400 | 500 | 2 |
| Update with unbalanced entries is rejected | 400 | 200 | 2 |
| Update with an unknown classification is rejected | 400 | 400 | 2 |
| Update with an endingDate outside the financial period is rejected | 400 | 200 | 2 |
| Update with a non-boolean included is rejected | 400 | 500 | 2 |
| Update with an empty JSON body is rejected | 400 | 500 | 2 |
| Update with an unknown journal id in the URL is rejected | 400/404 | 200 |  |
| Update with a malformed journal id in the URL is rejected | 400/404 | 200 |  |
| Update in an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Delete without auth token is rejected | 401 | 403 | 2 |
| Delete in an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |

## dc-data.json (27)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get DC data without auth token is rejected | 401 | 403 | 2 |
| Get DC data of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get DC data of unknown entity is denied (API returns 401 with the downstream message) | 401 | 400 | 3 |
| Get DC data with malformed entity id is a client error | 400/404 | 200 |  |
| Get DC data using a financial period of another entity is rejected | 400/401/403/404 | 200 |  |
| Get DC data with rowId=abc is a client error | 400 | 400 | 3 |
| Get DC data with rowId=1 is a client error (only true/false are accepted) | 400 | 400 | 2 |
| Get DC data with an empty rowId is a client error | 400 | 400 | 2 |
| Get DC data with filter and rowId=abc is a client error | 400 | 400 | 2 |
| Get DC data with filter without auth token is rejected | 401 | 403 | 2 |
| Get DC data with filter of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Update DC data without auth token is rejected | 401 | 403 | 2 |
| Update DC data of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Update DC data with a body that is not a list is a client error | 400 | 400 | 2 |
| Update DC data with a value that is not text is a client error | 400 | 400 | 2 |
| Update DC data with an element that matches neither path nor url is rejected (400 PATHNOTFOUND) | 400 | 400 | 2 |
| Update DC data with an invalid rowId header is a client error (like the GET) | 400 | 200 | 1 |
| Update DC data with a DateTime that is not a date is a client error | 400 | 400 | 2 |
| Update DC data with a date in day/month/year form is a client error | 400 | 400 | 2 |
| Update DC data with a date that does not exist (month 13) is a client error | 400 | 400 | 2 |
| Update DC data with a Boolean of "yes" is a client error (only true / false) | 400 | 400 | 2 |
| Update DC data with a Boolean of "1" is a client error | 400 | 400 | 2 |
| Update DC data with a Boolean that is a JSON true (not text) is a client error | 400 | 400 | 2 |
| Update DC data with a Currency that is not a number is a client error | 400 | 400 | 2 |
| Update DC data with a Currency with a thousands separator is a client error | 400 | 400 | 2 |
| Update DC data with a Currency that is a JSON number (not text) is a client error | 400 | 400 | 2 |
| Update DC data with one valid item and one unknown element is rejected (400 PATHNOTFOUND) | 400 | 400 | 2 |

## reporting-structure.json (17)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get reporting structure without auth token is rejected | 401 | 403 | 2 |
| Get reporting structure of unknown financial period is denied (API returns 401 with the downstream message) | 401 | 400 | 3 |
| Get reporting structure of unknown entity is denied (API returns 401 with the downstream message) | 401 | 400 | 3 |
| Get reporting structure with malformed financial period id is a client error (400) | 400 | 400 | 1 |
| Get reporting structure with malformed entity id is a client error | 400/404 | 200 |  |
| Add with a code that differs only in letter case is rejected too | 400 | 400 |  |
| Add below a malformed parent id is a client error (API answers "No requests found ...") | 400 | 400 | 2 |
| Add with an unknown entity definition is rejected | 400 | 400 |  |
| Add without a code is a client error | 400/422 | 500 |  |
| Add with an empty list is a client error (No requests found) | 400 | 400 | 2 |
| Add with a body that is not a list is a client error | 400 | 400 | 2 |
| Add without auth token is rejected | 401 | 403 | 2 |
| Add in an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Edit with a malformed id is a client error (API answers "No requests found ...") | 400 | 400 | 2 |
| Edit with a blank name is rejected like the add does | 400 | 200 |  |
| Edit with a name of 250 characters is rejected like the add does | 400 | 200 |  |
| Delete with a malformed id is a client error (API answers "No requests found ...") | 400 | 400 | 2 |

## entity-definitions.json (8)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Add with a body that is not a list is a client error | 400/422 | 500 |  |
| Add command without parameters is a client error | 400/422 | 500 |  |
| Add without auth token is rejected | 401 | 403 | 2 |
| Add in an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Delete a definition with a malformed id is a client error | 400/422 | 500 |  |
| Get entity definitions without auth token is rejected | 401 | 403 | 2 |
| Get entity definitions of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get entity definitions with malformed entity id is a client error | 400/404 | 200 |  |

## sources.json (4)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get sources without auth token is rejected | 401 | 403 | 2 |
| Get sources of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get sources of unknown entity is denied (API returns 401 with the downstream message) | 401 | 400 | 3 |
| Get sources with malformed entity id is a client error | 400/404 | 200 |  |

## reports.json (19)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get report attributes without auth token is rejected | 401 | 403 | 2 |
| Get report attributes of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get report attributes of unknown entity is denied (API returns 401 with the downstream message) | 401 | 400 | 3 |
| Request a report without auth token is rejected | 401 | 403 | 2 |
| Request a report of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Request a report with an unknown report id is a client error | 400 | 400 | 2 |
| Request a report with a malformed report id is a client error (API answers "Request body is required.") | 400 | 400 | 2 |
| Request a report with a report id that is plain text is a client error (API answers "Request body is required.") | 400 | 400 | 2 |
| Request a report without a report id is a client error | 400 | 400 | 2 |
| Request a report with a null report id is a client error | 400 | 400 | 2 |
| Request a report with an empty body is a client error | 400 | 400 | 2 |
| Request a report with a body that is a list is a client error | 400 | 400 | 2 |
| Report status without auth token is rejected | 401 | 403 | 2 |
| Report status of an unknown report request is not found (404) | 404 | 404 | 2 |
| Report status with a malformed report request id is not found (404, the id is read as all zeros) | 404 | 404 | 2 |
| Report status of unknown entity is denied (API returns 401 with the downstream message) | 401 | 400 | 2 |
| Download without auth token is rejected | 401 | 403 | 2 |
| Download of an unknown report request is not found (404) | 404 | 404 | 2 |
| Download with a malformed report request id is not found (404, the id is read as all zeros) | 404 | 404 | 2 |

## comparative-periods.json (4)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get comparative periods without parameters is a client error | 400/422 | 500 |  |
| Get comparative periods without auth token is rejected | 401 | 403 | 2 |
| Edit without parameters is a client error | 400/422 | 500 |  |
| Edit without auth token is rejected | 401 | 403 | 2 |

## table-rows.json (22)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Create row with rowCount 1.5 (not a whole number) is a client error | 400/422 | 500 |  |
| Create row with rowCount "abc" (text) is a client error | 400/422 | 500 |  |
| Create row with rowCount null is a client error | 400/422 | 500 |  |
| Create row with rowCount true (not a number) is a client error | 400/422 | 500 |  |
| A command in other letter case (createrow) is a client error | 400/422 | 500 |  |
| A command without the command name is a client error | 400/422 | 500 |  |
| A CreateRow without parameters is a client error | 400/422 | 500 |  |
| A CreateRow whose parameters are an object instead of a list is a client error | 400/422 | 500 |  |
| A request body that is one object instead of a list is a client error | 400/422 | 500 |  |
| A request with an empty body is a client error | 400/422 | 500 |  |
| A request body that is not valid JSON is a client error | 400/422 | 500 |  |
| Create row without auth token is rejected | 401 | 403 | 1 |
| Create row for an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 1 |
| Create row for an unknown reporting entity is denied (API returns 401, not 404) | 401 | 400 | 1 |
| Create row with a malformed reporting entity id is a client error (400, the message names no id) | 400 | 400 | 1 |
| A DeleteRow without parameters is a client error | 400/422 | 500 |  |
| A command in other letter case (deleterow) is a client error | 400/422 | 500 |  |
| Delete row without auth token is rejected | 401 | 403 | 1 |
| Delete a Group row with the Company tableId is rejected (Row does not exist) | 200 | 200 | 1 |
| Get DC data of the Group table after the rejected delete: the Group row is still there | 200 | 200 |  |
| Delete a Company row with the Group tableId is rejected (Row does not exist) | 200 | 200 | 1 |
| Get DC data of the Company table after the rejected delete: the Company row is still there | 200 | 200 |  |

## page-lists.json (18)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Add an item whose id is only spaces is rejected like a blank id | 200 | 200 |  |
| Add an item with a number as id is a client error | 400/422 | 500 |  |
| Add an item with a number as label is a client error | 400/422 | 500 |  |
| Edit an item with a number as label is a client error | 400/422 | 500 |  |
| Add without a path is a client error | 400/422 | 500 |  |
| Add with a path that is a text instead of a list is a client error | 400/422 | 500 |  |
| A request without action is a client error | 400/422 | 500 |  |
| A request with a null action is a client error | 400/422 | 500 |  |
| A request without parameters is a client error | 400/422 | 500 |  |
| A request whose parameters are an object instead of a list is a client error | 400/422 | 500 |  |
| A request with an empty entry is a client error | 400/422 | 500 |  |
| A request body that is one object instead of a list is a client error | 400/422 | 500 |  |
| A request with an empty body is a client error | 400/422 | 500 |  |
| A request body that is not valid JSON is a client error | 400/422 | 500 |  |
| Add without auth token is rejected | 401 | 403 | 1 |
| Add for an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 1 |
| Add for an unknown reporting entity is denied (API returns 401, not 404) | 401 | 400 | 1 |
| Add with a malformed reporting entity id is a client error (400, the message names no id) | 400 | 400 | 1 |

## regional-settings.json (37)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get regional settings reference without auth token is rejected | 401 | 403 | 1 |
| Get regional settings of the period without auth token is rejected | 401 | 403 | 1 |
| Get regional settings of an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 1 |
| Get regional settings of an unknown reporting entity is denied (API returns 401, not 404) | 401 | 400 | 1 |
| Get regional settings with a malformed reporting entity id is a client error | 400/404 | 200 |  |
| Update regional settings without languageFormat is rejected | 400 | 400 | 1 |
| Update regional settings with a blank languageFormat is rejected | 400 | 400 | 1 |
| Update regional settings with an unknown languageFormat (xx-YY) is rejected | 400 | 400 | 1 |
| Update regional settings with a neutral culture (en) as languageFormat is rejected | 400 | 400 | 1 |
| Update regional settings with a number as languageFormat is rejected | 400 | 400 | 2 |
| Update regional settings without negativeNumberFormat is rejected | 400 | 400 | 1 |
| Update regional settings without negativeCurrencyFormat is rejected | 400 | 400 | 1 |
| Update regional settings without positiveCurrencyFormat is rejected | 400 | 400 | 1 |
| Update regional settings with an invalid negativeNumberFormat is rejected | 400 | 400 | 1 |
| Update regional settings with an invalid negativeCurrencyFormat is rejected | 400 | 400 | 1 |
| Update regional settings with an invalid positiveCurrencyFormat is rejected | 400 | 400 | 1 |
| Update regional settings with an invalid dateFormat (zzzz) is rejected | 400 | 400 | 2 |
| Update regional settings with a blank dateFormat is rejected (changed 2026-12-08, see the table at the top) | 400 | 400 | 0 |
| Update regional settings without useNativeDigitsOption is rejected | 400 | 400 | 1 |
| Update regional settings with a useNativeDigitsOption outside 0-3 is rejected | 400 | 400 | 2 |
| Update regional settings with a useNativeDigitsOption that is not a number is rejected | 400 | 400 | 2 |
| Update regional settings with useNativeDigitsOption as a JSON number (not text) is rejected | 400 | 400 | 2 |
| Update regional settings with a null useNativeDigitsOption is a client error | 400/422 | 500 |  |
| Update regional settings with a currencySymbol of 50 characters is rejected (HTTP 400, slow: about 15 s; the error body says statusCode 500) | 400 | 400 |  |
| Update regional settings with a number as currencySymbol is rejected | 400 | 400 | 2 |
| Update regional settings with a number as decimalSeparator is rejected | 400 | 400 | 2 |
| Update regional settings with a malformed settings id is rejected | 400 | 400 | 2 |
| Update regional settings with a blank settings id is rejected | 400 | 400 | 2 |
| Update regional settings without a settings id is a client error (the id of the body is ignored) | 400/404 | 200 |  |
| Update regional settings with an unknown settings id is a client error (the id of the body is ignored) | 400/404 | 200 |  |
| Update regional settings with a list instead of an object is rejected | 400 | 400 | 1 |
| Update regional settings with an empty body is rejected | 400 | 400 | 1 |
| Update regional settings with a body that is not valid JSON is rejected | 400 | 400 | 1 |
| Update regional settings without auth token is rejected | 401 | 403 | 1 |
| Update regional settings of an unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 1 |
| Update regional settings of an unknown reporting entity is denied (API returns 401, not 404) | 401 | 400 | 1 |
| Update regional settings with a malformed reporting entity id is a client error (400, the message names no id) | 400 | 400 | 1 |

## template-entities.json (12)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Create without auth token is rejected | 401 | 403 | 2 |
| Create without name is rejected | 400 | 500 |  |
| Create without code is rejected | 400 | 500 |  |
| Create with malformed startDate is rejected | 400 | 500 |  |
| Get operation status without auth token is rejected | 401 | 403 | 2 |
| Get without auth token is rejected | 401 | 403 | 2 |
| Get by unknown id is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get by malformed id returns 404 | 404 | 400 |  |
| Get by id without auth token is rejected | 401 | 403 | 2 |
| Get financial periods without auth token is rejected | 401 | 403 | 2 |
| Get financial periods for unknown entity is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Publish without auth token is rejected | 401 | 403 | 2 |

## te-accounts.json (22)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get accounts without auth token is rejected | 401 | 403 | 2 |
| Create bulk accounts without auth token is rejected | 401 | 403 | 2 |
| Create the same accounts again is rejected (all 6 are duplicates) | 400 | 400 | 4 |
| Create with an empty list returns an empty result | 201 | 400 |  |
| Create account without name is rejected | 400 | 400 | 4 |
| Create account without code is rejected | 400 | 400 | 4 |
| Update without auth token is rejected | 401 | 403 | 2 |
| Update with an empty list is a no-op | 200 | 400 | 2 |
| Update with a body that is not a list is a client error | 400/422 | 500 |  |
| Update accounts in unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Create with duplicate codes inside one request is applied partially (207) | 207 | 207 | 4 |
| Create with a body that is not a list is a client error | 400/422 | 500 |  |
| Create accounts in unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get accounts of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get accounts of unknown entity is denied (API returns 401, not 404) | 401 | 400 | 2 |
| Get accounts using a financial period of another entity is rejected | 400/401/403/404 | 200 |  |
| Delete one account | 200 | 200 | 2 |
| Delete several accounts in one request | 200 | 200 | 2 |
| Delete an account that is already deleted is rejected | 400 | 400 | 3 |
| Delete an unknown account is rejected | 400 | 400 | 3 |
| Delete with an empty list does nothing (API returns 200) | 200 | 400 |  |
| Delete several accounts where one does not exist: the valid one is deleted, the unknown one is reported (HTTP 400) | 400 | 200 | 3 |

## te-categories.json (4)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get categories without auth token | 401 | 403 | 2 |
| Get categories of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get categories of unknown entity is denied (API returns 401, not 404) | 401 | 400 | 2 |
| Get categories using a financial period of another entity returns 404 | 404 | 404 | 2 |

## te-account-assignments.json (3)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get assignments without auth token | 401 | 403 | 2 |
| Get assignments of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get assignments using a financial period of another entity returns 404 | 404 | 404 | 2 |

## te-journal-classifications.json (3)

| test | normal status | release status | dropped checks |
|---|---|---|---|
| Get journal classifications without auth token | 401 | 403 | 2 |
| Get journal classifications of unknown financial period is denied (API returns 401, not 404) | 401 | 404 | 2 |
| Get journal classifications using a financial period of another entity returns 404 | 404 | 404 | 2 |
