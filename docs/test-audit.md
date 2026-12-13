# Test audit

Newest first.

## 2026-12-13: pageTheme for the standalone pages (K1011)

- Added `test/pageTheme.test.ts` (13 tests): the default expired-link page pinned byte for byte, light and dark variables, partial palettes, invalid values (script break-out, a color name, `rgb()`, a CSS break-out, a number, a 10,000-character string), a bad dark palette falling back to the light palette whole, theme values that are not objects, and the form, password retry and result pages.
- Skipped: browser rendering and contrast checks (the plugin does not check contrast and the README says so).

## 2026-12-08: links in the default emails (K892)

The default emails' HTML makes links of web addresses in their text, and some of that text is configured (`urls`) or written by staff (a decline note). Signup stores no link field of its own, so the stored-link checks other plugins have (writes refused, old values read as null) don't apply here.

| Promise | Test |
| --- | --- |
| Only `http://` and `https://` addresses become anchors; the text copy is unchanged | `test/links.test.ts`, `links http and https addresses` |
| `javascript:`, `vbscript:`, `data:`, mixed case, hidden tabs, newlines and control characters, and protocol-relative addresses never become anchors | `never links any other scheme or a protocol-relative address` |
| A value that hides an https address after another scheme links only the https part | `links only the https part of a value that starts with another scheme` |
| Quotes and angle brackets in a linked address stay escaped | `keeps quotes and brackets in a linked address escaped` |
| Every default email that carries a link or a note keeps unsafe values as text | `keeps bad values as text in every default email with a link or a note` |

The full suite passed 322 of 322, up from 317. Gaps added: the 5 tests above. With the link pattern widened to any scheme, 3 fail. Gaps skipped: a site's own email templates (passed as `emails`, the site's to test), and how real mail clients render the HTML.

## 2026-12-02: follow-ups from the 0.4.0 review, checked against 0.5.0

The full suite passed 317 of 317 (none skipped) after these changes, up from 310.

| Promise | Test |
| --- | --- |
| A confirm approves automatically when the request already has a data loader and a site hook reads a relationship with the request, and leaves no transaction id on the caller's request | `test/auto-approve.test.ts`, `still approves when a site hook reads with the request...` (failed before the fix) |
| Two confirms in a row on one request object both approve an adult whose hook reads earlier gifts, each in its own transaction, and no transaction id stays on the request | same file, `approves two requests in a row on one request object...` |
| One request's transaction id never lands on another request that shares its data loader | same file, `keeps one request's transaction id off another request...` |
| A help request dropped by the site-wide cap or a failed save is counted, a stored or never-offered one is not, and the rows hold no address or message | `test/sign-in-help.test.ts`, `dropped help requests` (first two tests) |
| `droppedHelpCount` refuses a time that hasn't passed and answers `null` when the count can't be read | same group, third test |
| `GET /signup/sign-in-help/dropped` answers managers of every site, and gives 403 to a manager of one site, a member and a signed-out visitor, and 400 to bad `hours`, without changing the count | same group, last test, and the setup test for the route |

- **Checked, no change.** The built-in limiter still refuses more than it needs to in a burst right at a limit. It keeps the promise that matters, never allowing more than the limit, and `test/builtin.test.ts` (`never allows more than the limit...`, real parallel calls, repeated) covers it. An exact fix needs an atomic counter, which the plugin can't assume on every database, so the README keeps telling hosts how a limiter of their own should behave.
- **Checked, no change.** The answer comes late when the checks plus the save take longer than `answerAfterMs`. The README's Answer time section says so. No test, since a slow database isn't something the suite can fake without a sleep.
- **Skipped.** An admin screen for the dropped count: it would need a custom component to look after, so the count is a function and a managers-only endpoint.

## 2026-12-01: review fixes for 0.5.0 (security and leak check)

The full suite passed 310 of 310 (none skipped) on 2026-12-01 after these fixes; the same suite had passed 302 of 302 twice before the admin button's tests and these were added. New tests:

| Promise | Test |
| --- | --- |
| A held link answers `badLink` on the read exactly like an unknown link (same message and status), shows no details, deletes nothing, and works again once the hold lifts | `test/site-switch.test.ts`, `at the read, answers a held link exactly like an unknown one...` |
| A resend whose request moves to another site between the first read and the transaction answers 409 and sends nothing | `gives 409 and sends nothing when a repeat sign-up moves the request to another site...` |
| `POST /signup/resend` takes JSON only: form, multipart, plain text and no content type give 415 and send nothing | `takes JSON only...` |
| The case-folding test builds its mixed-case address at run time, so the leak check (case-sensitive allow list) passes | `recentFailureCount` test, and `bash scripts/leak-check.sh` |

- **Skipped.** A timing floor for confirming held links: stated as a limit in the README instead, since no floor exists for the confirm endpoint.

## 2026-12-01: site-switch gaps (0.5.0, unfinished run)

Tests were written for every promise below in `test/site-switch.test.ts`. The full suite did not run to the end in the build session (one test file stalled, and it was stopped by hand), so none of these is confirmed passing. The first run of the older tests gave 243 passing and 5 failing, all from the waiting-account email, and those tests were updated afterwards and not rerun.

| Promise | Tests |
| --- | --- |
| `afterConfirm` gives only a valid same-site path, never fails the confirm, and logs no address or value | `afterConfirm (item 1)` |
| Only an exact `false` lets an address through, a held address answers the same, sends and stores nothing, and a held link answers `badLink` | `holdAddress (item 2)` |
| A resend replaces the link, respects status, mode and limits, tells staff why, and answers on time | `resendSignup (item 3)` |
| The endpoint refuses non-managers with 403 and answers 404 alike for unknown and unreadable requests | `the resend endpoint` |
| Locale and scope come from the stored request | `locale and scope in emails and notices (item 4)` |
| `linkHours` sets the expiry and bad values stop startup | `linkHours (item 5)` |
| A waiting account gets the existing-account email and the form answers the same | `a waiting account (item 8)` |
| `recentFailureCount` reads only, clamps, fails plainly, and no endpoint uses it | `recentFailureCount (item 9)` |
| Local API creation works and `onApprove` gets the stored site | `two checks that need no new option` |

- **Admin button (K969, added later the same day).** `test/client.test.tsx` runs in jsdom with the two Payload hooks mocked and covers: a real button naming the address, one POST of the id to `/api/signup/resend`, `aria-disabled` and the busy text with the address while sending, focus kept, a second click sending nothing, the endpoint's reason in the polite status region (success and a 202 "Not sent"), a 403 or network failure in the always-present `role="alert"` region, the note for a status other than `unverified`, and nothing for a new document or an unknown status.
- **Gaps.** The button has not run in a real Payload admin or browser, so the import map entry and the real `useDocumentInfo` and `useFormFields` are unchecked. The focus ring, target size and contrast are set in CSS and not measured.

## 2026-11-29: the site-wide help cap never shows

Suite: 245 tests before, 248 after (`npx vitest run`). Made-up typed addresses at example.com. Three tests from the entry below were replaced: the full-cap answer, the limiter that can't decide, and the limiter asked with `count`.

| Promise | Tests |
| --- | --- |
| At the last slot, a request and every later one get the same status, body, headers and answer time whether the address before them was offered help (with an account or without) or not, and the cap still holds | `test/sign-in-help.test.ts`, `at the last slot: the request and every later one look the same…` |
| Two requests at once at the last slot get the same answers either way, and no more than the cap is stored | `two at once at the last slot…` |
| Once the cap is full, every address gets the usual answer, nothing more is stored and nothing more is counted | `once the cap is full…` |
| A site-wide limiter that throws, rejects or answers anything but `true` stores nothing, logs it, and changes no answer | `a site-wide limiter that throws, rejects or answers anything but true…` |
| A help request that can't be saved is logged and answered as usual | `a request that would be stored but can't be saved…` |
| A site's own limiter is asked about `helpSite` only for a request that would be stored, with three arguments | `asks a site's own limiter about the site-wide cap only…` |
| The cap stores no more than its limit; past it the answer is the usual one | `stores no more than the site-wide cap…`, `counts toward the site-wide cap (helpSite) only requests that would be stored` |

- **Check against the earlier code.** All eight tests above fail when run against the previous cap code (a copy of its `src/` with these tests, outside the repo).
- **Skipped.** Several server instances counting at once. Answer times when the checks or the save outlast `answerAfterMs`, which the README states as a limit.

## 2026-11-29: a full site-wide help cap

Suite: 243 tests before, 245 after (`npx vitest run`). Made-up typed addresses at example.com.

| Promise | Tests |
| --- | --- |
| Once the site-wide cap is full, an address that is offered help and one that isn't get the same status, body and headers over HTTP, and the check that the cap is full counts nothing and stores nothing | `test/sign-in-help.test.ts`, `once the site-wide cap is full, answers an address that is offered help and one that isn't alike…` |
| A site's own limiter is asked about `helpSite` with `count: false` for every request, and with `count: true` only for a request that is stored | `asks a site's own limiter whether the site-wide cap is full without counting…` |
| A site-wide limiter that can't decide refuses every address | `refuses a request that would be stored when the site-wide limiter can't decide (fail closed)` |

- **Mutation check.** Without the read-only check before the offered check, the first test fails (202 against 429). Counting at that check fails both of the first two tests.
- **Skipped.** Several server instances reading the cap at once.

## 2026-11-29: what the site-wide help cap counts

Suite: 241 tests before, 243 after (`npx vitest run`). Made-up typed addresses at example.com.

| Promise | Tests |
| --- | --- |
| Requests refused by the per-address limit, the per-email limit or the offered check don't use up the site-wide cap; stored requests still reach it, and the next is refused and not stored | `test/sign-in-help.test.ts`, `counts toward the site-wide cap (helpSite) only requests that would be stored`, `limits requests for the whole site…`, `with no known client address…` |
| A site-wide limiter that can't decide refuses a request that would be stored | `refuses a request that would be stored when the site-wide limiter can't decide (fail closed)` |

- **Mutation check.** The old order (site-wide count first) fails the first and third tests above.
- **Skipped.** Several server instances counting at once.

## 2026-11-29: transactions, approval order and limits

Suite: 228 tests before, 241 after (`npx vitest run`). Made-up people at example.com.

| Promise | Tests |
| --- | --- |
| Without transactions the plugin won't start unless `allowWithoutTransactions: true` | `test/transactions.test.ts`, `starting up` (2) |
| `onApprove` runs while the account can't sign in, and is given it as it will be; a refusal leaves the account waiting on the automatic and the staff path; a failed activation sets the account and the request back to waiting | `approving without transactions` (4) |
| Help requests are capped for the whole site; staff notices are capped for the whole site and the requests are still stored | `test/sign-in-help.test.ts`, `limits requests for the whole site…`, `caps staff notices…` |
| With no client address, no shared per-address bucket for help or sign-up | `with no known client address…` (help), `with no known address, skips the per-address limit…` (sign-up) |
| A help request is answered after the set time, stored or not, without waiting for the notice | `answers after the set time…` |
| With Payload's default lock, a locked account's failures count, so step-up and help answer the same for an address with an account and one without; the help answer and its time match with a slow notice | `test/sign-in-help-lock.test.ts` (2) |
| The default client address reads no headers | `test/sign-in-help-lock.test.ts`, `the default client address` |

- **Mutation checks.** 10 mutations, each a Python string replace on one file, restored afterwards. All 10 fail a test: the locked-account error not recorded; the startup check removed; `onApprove` moved back after activation; the undo removed (it survived at first, because Payload leaves a promise on `req.transactionID` without transactions, so the deferred path never ran; the code now awaits it, and the mutation fails the test); the site-wide help limit removed; the notice cap removed; the notice awaited; a shared bucket for help and for sign-up with no address; a default that reads `x-forwarded-for`.
- **Now covered.** Timing of a stored help request against one that isn't, and Payload's lock, both skipped in the entry below.
- **Skipped.** A request save that fails after a successful activation without transactions: the code covers it by activating after the save, but no stand-in for a failed save was written. Payload's own sign-in answer for a locked account, which is Payload's. Other databases.

## 2026-11-29: automatic approval, the staff notice and sign-in help

Suite: 178 tests before, 228 after (`npx vitest run`). Made-up applicants and typed addresses at example.com, two made-up sites.

| Promise | Tests |
| --- | --- |
| Exactly `true` approves the way staff do, with no reviewer, the approved email and no staff notice | `test/auto-approve.test.ts`, first two tests |
| Any other answer, a throw or a rejection leaves the request waiting | `leaves the request for staff on any answer…`, `…when the rule throws…` |
| A flagged request is never put to the rule; a failed `onApprove`, a missing or active account, another mode, a caller's transaction and a decision by staff in the same moment all leave it as it was | the next six tests |
| The staff notice: nothing about the person by default, the site's own function, a failing notice, none set | `the staff notice` (4) |
| Failed REST sign-ins are recorded the same for an address with an account and one without; only a hash, a kind and a time are stored; the answer is the same | `test/sign-in-help.test.ts`, `failed sign-ins through Payload's own login` (6) |
| `needsStepUp`: 3 in an hour, the window, read only, `unknown` on a read error or when off | `needsStepUp` (4) |
| `needsSignInHelp`: 2 runs in 7 days, the same for any address, false on a read error | `needsSignInHelp` (2) |
| A help request is stored only for an offered address, with the same answer; no account lookup; both limits; every fail-closed path; the endpoint | `a help request` (11) |
| Help requests: signed out, wrong role, another site, exact `true`, exact `'all'` or ids, no create, fixed fields, Handled deletes, the failure record closed | `who reads and handles help requests` (8) |
| Retention of both collections; nothing added when off; startup refusals | `retention`, `setup` |

- **No account lookup** is checked by watching every read the database adapter makes during two help requests: none names the users collection.
- **Stand-ins.** Mailers; a failing read or write, made by replacing `payload.count`, `payload.create` or `payload.findByID` for one collection; sign-in help switched off on a running instance by clearing its resolved setting.
- **Mutation checks.** 16 mutations, each a Python string replace on one file, restored byte for byte (checked by SHA-256). 15 failed the suite on the first run. The one that survived was approval tried inside a caller's transaction: the request isn't committed yet there, so the approval found nothing to approve and the result looked the same. Its test now also checks what staff are told, and the mutation fails it. The 16: a falsy-only check on the rule's answer; the flag check removed; any mode; the confirming user kept as reviewer; an active account accepted; approval tried inside a caller's transaction; any signed-in user as manager; loose `'all'`; unchecked site ids; typed fields editable; Handled not deleting; every address stored; the typed-address limit removed; a request with no site stored; every REST error recorded; the address stored unhashed.
- **Skipped.** GraphQL sign-in, which Payload gives no collection error hook. Timing differences between a stored help request and one that isn't: both depend only on what was typed, never on an account. Two failures in the same millisecond, which can count toward one run only. Payload's own account lock, which is the site's setting.

## 2026-11-27: the 0.3.0 changes (K891)

Suite: 61 tests before, 178 after (`npx vitest run`).

| Promise | Tests |
| --- | --- |
| The set answer time, its default and bounds, `waitUntil`, and log lines limited to listed names and codes | `test/answer.test.ts` |
| The built-in limiter's limits under bursts | `test/builtin.test.ts` |
| Refusals for details that can't be accepted, requests at the same moment, callers' transactions, nothing unique in the config or in MongoDB's indexes, and the order of the per-request checks | `test/details.test.ts` |

- **Mocked.** Mailers and errors, some limiters, an unreadable index list, a missing model and other adapters' names.
- **SQLite probe, outside the suite** (local file, `@payloadcms/db-sqlite` 3.92.1 in a scratch copy): a caller's transaction that had already written, with transactions on.
- **Skipped.** PostgreSQL, and SQLite in the suite (it would add a dependency). Hosted MongoDB-compatible services, sharded clusters, larger replica sets, several server instances, a real serverless host and real email: none can run here.

## 2026-11-22: token lookups match the site

Suite: 58 tests before, 61 after (`npx vitest run`).

- **The gap.** With `scopeField`, a request recorded its site, but showing and confirming it looked the token up on its own, so a link from one site worked on another. No test used `scopeField` at all.
- **Tests added** (`test/scope.test.ts`, its own config with two made-up sites): the site is recorded; a link neither shows nor confirms on the other site, makes no account, leaves the request unverified, and still works on its own site; no site and a `scopeFor` that throws both refuse with `badLink` (fails closed). With the fix taken out, the two refusal tests fail.
- **Skipped.** `linkUsed` (the wait after two confirms race) stays unscoped on purpose: it only decides which refusal to show, and scoping it would report another site's open link as used.

## 2026-11-16: reading a request by token over HTTP

Suite: 55 tests before, 58 after (`npx vitest run`).

- **The gap.** `readSignupRequest` and the confirm page already read without consuming the link (covered), but a site with its own client-side page had no HTTP way to read the details.
- **Tests added.** `GET /signup/details`: the verify limit gives 429 and a refused read leaves the link working; only `email` and `details` come back, with no ids, unlisted or restricted fields, or check-only answers; two reads are equal; the link still confirms after; unknown, used, expired and empty tokens give the identical 400 `badLink`.
- **Skipped.** Token comparison is a lookup on a keyed hash, the same path as confirming, so no separate timing test. Mutation checks not run for this small change.

## 2026-11-11: the security read on d2e758a

Suite: 49 tests before, 55 after (`npx vitest run`; the race test was written first and failed with a Mongo write conflict).

- **Tests added.** A cookie with a character past `~` refuses with 503 and stores and emails nothing: on a taken request, on a refusal, and at confirm. Headers a check adds through `req.responseHeaders` don't reach the request or verify response, and a request's own list is put back untouched. With `x-real-ip`, faked first `x-forwarded-for` entries share one count; without it, the last entry counts. Two confirms of one link at once: one account, and the other gets `badLink`. Signed-out create with `signupInternal` as `'true'`, `1`, `{}` or `'yes'` is refused.
- **Mutation checks.** 8 mutations, each a Python string replace, restored exactly (checked by SHA-256). All 8 fail the suite: the old cookie check; `x-real-ip` ignored; the first `x-forwarded-for` entry; the race not handled; a truthy internal mark; the empty list not given; the request's own list not put back; checks run without the helper.
- **Skipped.** Without transactions (no replica set) the race isn't a database conflict; that case was accepted in the confirm-checks security read and isn't tested.

## 2026-11-11: after merging confirm-checks, the confirm paths too

Suite: 44 tests after the merge, 48 now (`npx vitest run`).

- **The gaps.** `readSignupRequest` still copied the request, so its rate limit counted every reader as "unknown". Confirm checks could return `setCookies`, but nothing set them. No test confirmed through `POST /api/signup/verify` as a real REST request, and doing so found a third bug: the guard against signed-out account creation (`payloadAPI` is `REST`) also refused Sign-up's own create, a 500 for every confirm once a site had users.
- **The change.** `readSignupRequest` uses `requestFor`. Confirm checks get the request itself and their cookies go on the verify response (JSON and page, confirmed and refused) and on `verifySignup`'s result and error. Sign-up's own user create carries `context.signupInternal`, which the guard lets through; a signed-out REST create is still refused (the existing test).
- **Tests added.** Through the real endpoint: confirm checks see the request's cookie and address; a confirm check's cookie on a 200, a JSON 400 refusal and a page refusal; a cookie with a line break refuses with 503, sets nothing and makes no account; `verifySignup` returns the cookies; reads of the confirm page counted by address.
- **Mutation checks.** 7 mutations, each a Python string replace, restored exactly (checked by SHA-256). All 7 fail the suite: `readSignupRequest` copying; confirm cookies not collected; the JSON answer, the refusal and the error page each dropping them; confirm checks handed a copy; the create not marked internal.

## 2026-11-11: the request itself reaches checks; checks may set cookies

Suite: 30 tests before, 36 after (`npx vitest run`). Prompted by the combo test with Age Gate (branch `combo-tests`), which found that the endpoint broke the pairing.

- **The gaps.** Every test called `submitSignup` directly with a plain object, so nothing went through `POST /api/signup/request` with a real request. There, `{ ...req, payload }` dropped Payload's `headers` getter: checks saw no headers (Age Gate threw, so everyone got 503), and the limiter saw no address (one "unknown" count for the whole site). A check had no way to set a cookie on the response.
- **The change.** `requestFor` (`src/util.ts`) uses Payload's request as it is and completes a partial one with `createLocalReq`; `submitSignup` and `verifySignup` use it. Copies made for transactions keep `headers`. `CheckResult.setCookies`, set by the endpoint on taken and refused requests, handed back on the result and on `SignupError`.
- **Tests added.** Through the real endpoint: two addresses get separate built-in limiter counts (the third from one address is 429, the other address still 202); a check sees the request's cookie and address; confirm attempts are counted by address too; a check's cookies are set on a 202 and on a 400 refusal and stay out of the body; `submitSignup` returns them on the result and the error; a cookie with a line break, or not a list, refuses with 503 and sets nothing.
- **Mutation checks.** 6 mutations, each a Python string replace, restored exactly (checked by SHA-256). All 6 fail the suite: the spread copy put back in `submitSignup` (3 tests fail) and in `verifySignup` (1); the endpoint not setting the cookies; no validation of `setCookies`; a refusal without its cookies; cookies not collected.
- **Skipped.** `verifySignup` through the endpoint with a header-reading hook: no check runs at confirm on this branch.

## 2026-11-11: only an exact `true` from `access.manage` passes

Suite: 28 tests before, 30 after (`npx vitest run`, real Payload, in-memory MongoDB, made-up applicants at example.com). Prompted by an access-control sweep across the plugins; the fix follows payload-plugin-sponsors.

- **The gap.** `access.manage` was passed raw as the read, update and delete access of sign-up requests (applicants' emails and details) and as the settings global's read and update. A truthy answer like `1` was a yes, an object was read by Payload as a query (so `{ email: { exists: true } }` would list every request), and a throw became a 500. `signupStatus` already required `=== true`.
- **The change.** `src/access.ts`: `exactlyTrue` (only `true` passes; a throw or rejection is `false`) and `isManager` (signed in, and `access.manage` answered exactly `true`). The requests collection, the settings global and `signupStatus` all use it. `access.manage` stays typed as Payload's `Access`; its answer is never passed to Payload.
- **Tests.** "only an exact yes from access.manage": each of `1`, `'yes'`, `{}`, a query-shaped object, a thrown error and a rejected promise. Staff can't list, read, decide or delete requests, read or change the settings, or see another account's `signupStatus`; nothing changes. Signed out is a no even with `true`. With `true`, staff see every request and the settings, and decide. REST through `handleEndpoints` with a real login and a throwing `access.manage`: 403 for the queue and the settings, never a 500; 200 with `true`.
- **Mutation checks.** 9 mutations, each a Python string replace on the file, restored byte for byte (checked by SHA-256). All 9 fail the suite: truthy passing in `exactlyTrue`; errors rethrown; `isManager` without its sign-in check; the raw `o.manage` put back at requests read, update and delete and settings read and update; a truthy `signupStatus` check.
- **Skipped.** Per-site queues under a tenant plugin come from that plugin's access, not this one, and aren't tested here.

## 2026-11-10: confirm checks (0.1.1)

| Promise | Test |
| --- | --- |
| A refusal at confirm declines: no account, the stored link hash cleared, asking again changes nothing | `checks again at confirm > declines at confirm…` |
| A confirm check that breaks refuses for now; the request and the same link still work later | `… > refuses for now when a confirm check breaks…` |
| Confirm checks see details and the flag, never check-only answers; their flag and user data are kept | `… > sees the stored details and flag…` |

Mutation check: 5 of 5 guards caught, after adding a check that the token hash is cleared in the stored row (it first survived, because the status filter alone also kills the link). Skipped: confirm checks in open mode separately, since the checks run before the mode is looked at.

## 2026-11-10: second audit, after the security read

The security read's two required fixes changed the flow (the password is chosen when confirming; `access.manage` is required). Tests rewritten to match, and these added:

- Refusing to start without `access.manage`.
- Asking with someone else's address gives the asker nothing; the owner's password is the only one that works.
- An address that got an account (an invitation) between asking and confirming: nothing new is made.
- A signed-in member who isn't staff can't read the queue or the settings, change the mode, or decide a request.
- `signupStatus` shown only to the account and to staff; checks' `userData` never shown in the queue.
- A request with no network address counts under "unknown".
- The confirm page asks for the password twice; a mismatch keeps the form and makes nothing.

28 tests.

## 2026-11-10: first audit, before 0.1.0

What the README promises, and the test that proves each:

| Promise | Test |
| --- | --- |
| Starts closed; closed and invite-only refuse with the site's message; the setting changes the mode at once | `modes > starts closed…` |
| The form can ask the mode | `modes > reports the mode` |
| Approval: verify, a disabled account, "waiting" only after the right password, approve activates, `onApprove`, "You're in" | `approval mode > verifies the email…` |
| Decline deletes the account, sends the note, and a repeat changes nothing | `approval mode > declines…` |
| A failed `onApprove` rolls everything back, with no email | `approval mode > rolls the approval back…` |
| Open mode activates on verifying, with one email; shutting sign-up in between leaves it waiting | `open mode` (2) |
| The same answer for an existing account (email to its owner), and for one already waiting (no email) | `no account enumeration` (2) |
| A repeat before verifying replaces the request, the password and the link | `no account enumeration > replaces…` |
| Check refusals shown, nothing stored; a broken check refuses; flags and user data carried; answers never stored | `refusals` (2) and `approval mode > verifies…` |
| Bad email, short password, missing required details, failed or broken human check: refused | `refusals > refuses a bad email…` |
| Expired, used and made-up links refused; opening the link verifies nothing; the button verifies | `refusals` (2), `builtin > the email link` |
| Rate limits: address and site refuse, email goes quiet, a broken limiter refuses | `rate limits` |
| The built-in limiter counts and stores only hashes | `builtin > the built-in rate limiter` |
| Staff decide only waiting requests and change nothing else; decided can't be changed | `staff and access > lets staff…` |
| The queue, settings and counts are closed to others; nobody can set `signupStatus` | `staff and access > keeps the queue…` |
| No signed-out account creation once there are users | `builtin > accounts only through sign-up` |
| Retention deletes the right requests and unconfirmed accounts, keeps waiting ones | `retention` |

Gaps skipped, and why:
- **`scopeField` with a real tenant plugin.** The first site's integration covers it on a real site; a fake tenant field here would test the fake.
- **Real email delivery.** It needs the site's email adapter; the first site tests it.
- **The very first user through the API** (allowed so a new site can start). Payload's own first-register flow, which needs no test here.
- **Timing differences** between "new address" and "existing account". Both do a few database calls and send one email. Not measured, so not claimed.

22 tests.

## 2026-11-10: 0.1.1, the confirm page shows the request

| Promise | Test |
| --- | --- |
| `readSignupRequest` gives the email and configured fields as words; it doesn't use up the link; check answers and check-set user data aren't shown | `the confirm page > reads the email and the details…` |
| Used, made-up, wrong-type and expired links read as `badLink`; reads count against the verify limit | `the confirm page > reads…` and `refuses an expired link…` |
| The page shows the request above the form, escaped; a dead link says so with no form; a refused limiter leaves the form without the summary | `the confirm page > shows the request…` |

| Only listed fields show; hidden and read-restricted fields never show, even when listed | `the confirm page > shows only the fields the site listed…` |
| A password retry keeps the summary; a mismatch counts against the verify limit; a short password doesn't count twice | `the confirm page > keeps the summary on a password retry…` |
| The email and labels are escaped (an address written straight to the database) | `the confirm page > shows the request…` |

Gaps added: the five tests above, after the security read's mutation check found the hidden-field skip and two escapes untested. A second mutation check catches all six guards. Gaps skipped: dropping `status: unverified` from the read's query isn't caught, because used links lose their token hash anyway; the condition is kept as a backup.
