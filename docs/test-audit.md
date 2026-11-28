# Test audit

Newest first.

## 2026-11-27: when the per-request unique check runs (K891)

Suite: 176 tests before, 178 after (`npx vitest run`).

- **The gap.** No test said whether a request turned away by the human check or a limit reads the indexes.
- **Tests added** (`test/details.test.ts`, now 86), through `submitSignup` and the route (2). A failed or broken human check, a full site or address limit and a broken limiter give their usual refusal, with no index read, no watched database call and no log line from this check. With a unique index in place, an allowed request reads the indexes once and is refused the same way in six address states, after both limits and before the email limit, any watched lookup or write, or mail.
- **Test changed.** The two-requests test for an index only the database has now expects the site and address limits to count each request.
- **Skipped.** The built-in limiter in this ordering: the tests use stand-in limiters, and `test/builtin.test.ts` covers the built-in one.

## 2026-11-27: unique indexes in the database, and blocks that refer back (K891)

Suite: 164 tests before, 176 after (`npx vitest run`).

- **The gaps.** The unique rule read the config only, and the one test with an index made in MongoDB sent a single request per state. No test sent two in a row. No test gave the config walk a block that leads back to itself.
- **Tests added** (`test/details.test.ts`, now 84). With an index only the database has, two requests are refused the same way in six address states through `submitSignup` and the route, with transactions on and off, and nothing is looked up, written or mailed (2). A unique index on two fields, with a collation, hidden or with `prepareUnique` is refused, passes once dropped, and is refused again when added to a running site (4). A site with one doesn't restart, and the indexes the plugin and Payload make don't count (1). A collection that isn't there yet passes (1). A list that can't be read refuses every address alike and stops startup (1). A missing model on MongoDB refuses (1). A block that holds itself, and two that hold each other, are each read once (2).
- **Test changed.** The old test with an index made in MongoDB now stands for an adapter whose indexes aren't read, using a stand-in adapter name, and still expects the same 503.
- **Against 8ac248e** (this file on a separate copy): 11 of the 84 fail. The absent-collection test and the stand-in adapter test pass there, as expected. A probe there answered 202 then 503 with transactions, for new and unverified addresses.
- **Mocked.** The unreadable list (error code 13), the missing model and the other adapter's name.
- **Skipped.** SQL and PostgreSQL indexes, which aren't read. A database user without `listIndexes` for real. Hosted services that speak MongoDB's protocol, sharded clusters and replica sets with more than one member. A start with `disableDBConnect`. An index added between the read and the save. A cycle of blocks on a running site (the walk is tested on the config alone).

## 2026-11-27: nothing on a request can be unique (K891)

Suite: 155 tests before, 164 after (`npx vitest run`).

- **The gap.** No test sent two requests in a row for one address with two unique fields. The second could answer differently by address.
- **Tests added** (`test/details.test.ts`, now 72). On a site with two unique fields, started without `onInit`, the two requests answer the same for six address states through `submitSignup` and the route, with nothing saved (1). The site doesn't start with `onInit` on (1). Nine places a unique setting can be, checked on the finished config (9). An index made straight in MongoDB gets the same 503 for every state, before any lookup (1).
- **Tests removed** (3). The quiet answer for a taken value in two entries, and a repeat keeping its own unique value: that setup is now refused. The two host hook tests stay, on a plain field.
- **Against 7f56818** (this file on a separate copy): the two-request test fails because a new address is refused where an existing account gets the usual answer. The startup test fails because the site starts.
- **Skipped.** An index made straight in an SQL database. A repeat of the same value against such an index can still differ by address, which is why it isn't supported.

## 2026-11-27: a site's own refusal beside a taken value (K891)

Suite: 153 tests before, 155 after (`npx vitest run`).

- **The gap.** No test had the save fail for another reason after the check had seen a taken value.
- **Tests added** (`test/details.test.ts`, now 63). A site's `beforeChange` hook that refuses, naming another field or the unique field, fails the same way with a taken value as with a free one (2). Both fail against f36bca6.
- **Skipped.** Two unique fields taken at once. A failed save's effect on a caller's own transaction, which is Payload's behavior and is described in the README.

## 2026-11-27: review follow-ups (K891)

Suite: 147 tests before, 153 after (`npx vitest run`).

- **Tests added.** In `test/details.test.ts` (now 61): a unique value held by another request, in six address states through `submitSignup` and the route (2); a `ValidationError` the check didn't foresee is still thrown (1); a caller's transaction under the MongoDB adapter's name and under another name, with the caller's own work kept (2). The second changes only the adapter's name, on MongoDB. In `test/answer.test.ts` (now 26): only listed log names and codes are repeated (1).
- **Against dc11e78** (these two files on a separate copy): 4 of the 6 fail. The unforeseen-error test and the MongoDB caller's-transaction test pass there, as they should.
- **SQLite probe, outside the suite** (local file, `@payloadcms/db-sqlite` 3.92.1 installed in a scratch copy). A caller's transaction that had written failed on dc11e78 and works now. A taken unique value raised `ValidationError` for a new address on dc11e78 with transactions on or off; now only with them off.
- **Skipped.** A SQLite adapter in the suite, because it would add a dependency. A value taken between the check and the save. PostgreSQL.

## 2026-11-27: requests that can't be accepted, and requests at the same moment (K891)

Suite: 91 tests before, 147 after (`npx vitest run`).

- **The gaps.** No test sent details that can't be accepted for each state of an address, or sent several requests for one address at once.
- **Tests added** (`test/details.test.ts`, 56). Twelve kinds of details that can't be accepted, in six address states, through `submitSignup` and the route (24 tests): the same status, body, cookies, database calls, limit checks, logs and no email, with nothing changed. An email Payload won't save, for a new address and one past the limit, through both (2). Six unusual but accepted values in every state through both (12). The check saves nothing and runs no hook on a saved request, and a repeat keeping its own value in a unique field is still taken (2). Ten of the kinds with transactions off: same answer, nothing written (10). Six requests at once, five rounds, in five states (5), and a collision inside a caller's transaction left to the caller (1).
- **Against 97eb1a5** (this file run on a separate copy): 38 of 56 fail. The 18 that pass are the 12 accepted-value tests, the saves-nothing and unique-field tests, and four same-moment states. The accepted-value, saves-nothing and unique-field tests check behavior that must hold on both. The unverified-request state fails there. The caller's-transaction test fails there only on its count of transactions begun.
- **Changed.** The two tests in `answer.test.ts` that make saving fail now fail the commit, because the check begins a transaction of its own first.
- **Skipped.** PostgreSQL and SQLite, localized fields, blocks and rich text in `fields`, and several server instances. With transactions off, the two kinds refused only when written aren't tested because the check doesn't cover them.

## 2026-11-27: answer time, logs and tries made at the same moment (K891)

Suite: 61 tests before, 91 after (`npx vitest run`).

- **The gaps.** No test measured when a request was answered, looked at what a log line held, or made tries at the same moment.
- **Tests added** (`test/answer.test.ts`, 25): five outcomes with a mailer that is quick, slow, failing and stuck, each answered no sooner than the set time and within 400 ms after it, with the same mail and stored requests as before; the same status and body through the route; the clock starting after the checks; a failed save held to the same time; a slow save never answered early; the default and bounds. `waitUntil`: once for every outcome, settling after the email, never rejecting, safe when it throws, and the warning without it. A late email failure. Every log call in the plugin with a stub error carrying a made-up address and name, and `safeError` on its own.
- **Tests added** (`test/builtin.test.ts`, 5): bursts of 12 at limits of 1, 2 and 5, four rounds each, never over, with only allowed tries left counted; a burst of 10 for one email sending at most one; a count that fails refuses and leaves no try.
- **Changed.** The other test configs set `answerAfterMs: 500` to keep the suite quick.
- **Against 0.2.0** (`answer.test.ts` and `builtin.test.ts` run on a separate copy of 09b99f4): 28 of 38 fail. All 4 burst tests fail by going over the limit. The 10 that pass are 8 older tests, the slow-save test and the failed-count test, which hold on both. In the log tests for the two kinds of site check, 0.2.0 already left out the message, so they fail there only because no code is logged. Two others cover new code (the `safeError` helper and the refused-try log line).
- **Skipped.** A real serverless host, real email, several server instances and timing over a network: none can run here. Timing is checked with margins, not statistically.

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
