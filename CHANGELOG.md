# Changelog

## Unreleased

- The admin button reads "Resend link" (and "Sending…"). The address moved to the line under it and stays in the button's accessible name.

- **Optional `pageTheme` for the standalone pages.** Security release: no. Host action: none. It sets light and dark colors (hex only) for the confirmation form and its result pages, and Color Theory's `pageColors(theme)` fits. A palette with any invalid color falls back whole (light to the built-in colors, dark to the light palette), so a bad value can't pair a host color with a built-in one. A valid but partial palette can still read badly, for example a dark palette with only a light `text` keeps the light background. The plugin uses your colors as given and does not check their contrast; check an exact-mode Color Theory accent yourself. With no option the pages are unchanged. Tested: 13 tests in `test/pageTheme.test.ts` (default page unchanged, both palettes, partial and invalid palettes, odd theme values, form, retry and result pages). Not tested: in a browser, or with Color Theory running.

- **Tests for links in the default emails.** The HTML of the default emails turns only `http://` and `https://` addresses into links. New tests check that other schemes and protocol-relative addresses stay plain escaped text, in every default email that carries a configured link or a staff note, and that quotes in a linked address can't add an attribute. No change to the plugin's code.

Tested: the full suite passes, 322 of 322 (5 new in `test/links.test.ts`, no database), with typecheck, build and the leak check. With the link pattern widened to any scheme, 3 of the new tests fail. Not tested: how a real mail client shows these emails.

- **Fix: automatic approval was skipped when a site's own hook read with the request.** Payload's data loader copies the transaction id of its batch onto the request it was made for. The confirm's transaction ran on a copy of the caller's request that shared that loader, so a hook of the site's (one that fills a relationship, say) left the transaction's id on the caller's own request. Once the confirm committed, Sign-up took that id for a transaction the caller had opened, and left the request waiting for staff. The copies now get a loader of their own, so two confirms in a row on one request object each approve, and no transaction id passes from one request to another.
- **Dropped help requests are counted.** A help request that would have been stored but wasn't (the site-wide cap reached or unreadable, or the save failing) adds a row of kind `dropped` to `sign-in-failures`: a fixed key and the time, no address, no message, kept 7 days. New `droppedHelpCount(payload, sinceMs)` and a managers-only `GET /api/signup/sign-in-help/dropped?hours=` (1 to 168, default 24), which answers 403 to a manager of one site when `scopeField` is set.
- README: the rate-limit line now says exactly what a broken limiter does for the help cap, and the sign-in help section asks hosts to put `verifyHuman` or another bot check in front of the help form.

Tested: the full suite passes, 317 of 317, against an in-memory MongoDB replica set. New tests: the loader fix (three: one confirm, two in a row on one request object, and one loader shared by two requests; a request that already has a loader, with a hook reading a relationship, confirms and approves, and the request keeps no transaction id), the count for a cap drop and a failed save (and nothing for a stored or never-offered request, and no address or message in the rows), the time window and the errors, and the endpoint for a manager of every site, a manager of one site, a member, a signed-out visitor and bad `hours`. Not tested: a real site, a slow database, several instances, and a host's own limiter under concurrent load. The built-in limiter is unchanged: in a burst right at a limit it can still refuse more tries than it needs to, as the README says, and a test already checks that it never allows more than the limit.

## 0.5.0 (2026-12-02)

**Security release: no. Host action: yes.** Run `payload generate:importmap` after upgrading so the admin finds the new resend button. `POST /api/signup/resend` accepts JSON only and answers 415 otherwise. The admin button comes from the new `@extantape/payload-plugin-signup/client` export, which has an optional peer dependency on `@payloadcms/ui` (`^3.80.0`). Hardening in this release: a held address answers like an expired link on read and confirm, and resend re-reads the request inside its transaction.

Eleven changes from the site-switch design (`docs/architecture/0001-site-switch-gaps.md`). Two behave differently for existing sites.

Changes to existing behavior:

- **A person whose request is waiting for approval now gets the existing-account email** when they ask again, with `account.status` of `'pending'` in its context. The default wording says the request is waiting and has no sign-in link. The form's answer is unchanged.
- **`verifyHours` is checked and deprecated for `linkHours`.** It must be a whole number from 1 to 168, and giving both names with different values stops startup.
- The requests collection has a new read-only `locale` field.

New:

- `afterConfirm`: a function that names a same-site path to send the person to after they confirm. The plugin's page answers `303` to a valid path, and JSON gains `next`. Anything else is dropped and logged without the value.
- `holdAddress`: only an exact `false` lets an address through. A held address gets the same form answer, with no request and no email. A held address's link answers like an expired one and the request is deleted.
- `resendSignup` and `POST /api/signup/resend` (managers only): a new link for a request that was never confirmed, with the same limits as a new request. The staff answer says what happened.
- `locale` and `scope` in every email and staff notice, from the values stored on the request. `onApprove` gets `scope`.
- `linkHours`, `recentFailureCount` (server code only, reads only), and the internal `addressOutcome` that `submitSignup` and `resendSignup` share.
- `ResendLinkButton`, an admin button on the sign-up request's edit page (a `resendLink` field in the sidebar, shown only for unconfirmed requests) that resends the link and shows the reason the endpoint gives. It reads the request from Payload's `useDocumentInfo` and `useFormFields`, so the host's `@payloadcms/ui` is an optional peer dependency. It comes from the new `./client` export, and `react` (`>=19`) is now a peer dependency. **Hosts must regenerate the import map with `payload generate:importmap` after upgrading.**

Fixes after review: a held link now answers `badLink` on the confirm page and the details endpoint (the read never deletes), a resend re-reads the request inside its transaction and answers 409 if the site changed, and `POST /api/signup/resend` takes JSON only (415 otherwise).

Tested: the full suite passes, 310 of 310. New tests in `test/site-switch.test.ts` against an in-memory MongoDB replica set (see the counts in `docs/test-audit.md`), covering each item, the held and account refusals, the endpoint's 403 and 404 cases, and the two checks that need no new option. The button has jsdom tests (with the two Payload hooks mocked) in `test/client.test.tsx`: one send to `/api/signup/resend`, the busy state, the reason on success and on a refusal, an alert on failure, and a double click sending once. Not tested: the button in a real Payload admin or browser (so the import map entry and the real hooks are unchecked), a screen reader, contrast in a real theme, a real mail provider, SQL databases, and any real site.

## 0.4.0 (2026-11-29)

**Breaking changes for every site, with security hardening: read Changes to existing behavior before upgrading (transactions required, client address no longer read from headers by default, onApprove runs before activation).**

Three optional features, all off until set, and four changes to existing behavior that every site should read before upgrading.

Changes to existing behavior:

- **The plugin won't start on a database without transactions** (MongoDB needs a replica set) unless the host sets the new option `allowWithoutTransactions: true`. Without transactions, the account is activated only after the request is saved as approved, and if that fails, the account and the request are set back to waiting.
- **`onApprove` now runs before the account is activated**, for staff approvals, open mode and automatic approval alike. If it throws, the account stays unable to sign in. It's given the account as it will be, with `signupStatus: 'active'`.
- **The client address is no longer read from headers by default.** `clientAddress` now defaults to none, and without an address the per-address limits are skipped while the site-wide ones hold. A host behind one proxy that sets `x-real-ip` (Vercel does) passes the new export `addressFromProxyHeaders` to keep the earlier counting. A host's own `rateLimit` is no longer asked about an `unknown` key.
- New rate-limit kind `staffNotice` (30 an hour, site-wide). A host's own `rateLimit` is asked about it whenever `notifyStaff` is set, so make sure it answers for kinds it doesn't know.

New features:

- New option `autoApprove`, for approval mode. Once a person has confirmed, the site's function is asked about the waiting request and its account. An answer of exactly `true` approves it through the same save staff make, so `onApprove`, the approved email and the decision time are the same, with **Decided by** left empty. Any other answer, a thrown error, a request a check flagged, an account that isn't there and waiting, or an approval that fails leaves it waiting for staff. Confirming then answers `active`. Inside a caller's own transaction it isn't tried.
- New option `notifyStaff`: a list of addresses or a function, told when a confirmed request is left for staff, with the reason, and when a sign-in help request is stored. A request approved automatically or in open mode sends nothing. New email `emails.staffNotice`, which by default gives the reason and an admin link and leaves out the person's details.
- New option `signInHelp`. Failed sign-ins through Payload's REST login are recorded against the typed address, whether or not an account has it, as a keyed hash, a kind and a time, kept 7 days. New functions `needsStepUp` (`'yes'`, `'no'` or `'unknown'`, after 3 failures in an hour by default), `needsSignInHelp` (after 2 runs in 7 days by default), `recordSignInFailure` for a site's own form, and `requestSignInHelp`, also at `POST /api/signup/sign-in-help`. A help request is stored only for an address that would be offered help, and no account is looked up. What a caller sees, then or on any later request, is the same whether or not a request was stored. Three rate limits fail closed. New collections `sign-in-failures` (closed to everyone) and `sign-in-help` (managers only, no create over the API, typed fields fixed, Handled deletes, 90 days). With `scopeField`, `signInHelp.sites` is required and decides which sites a manager sees. The plugin locks no accounts.
- `pruneSignupRequests` also deletes old failure records and help requests, and returns `signInFailures` and `helpRequests` beside the counts it had.
- New rate-limit kinds `help`, `helpEmail` and `helpSite` (20 an hour, site-wide). A site's own `rateLimit` function is asked about them only when `signInHelp` is on.
- The per-network and per-email help limits count every request and answer 429 `busy` past their limit. The site-wide cap (`helpSite`) stores at most 20 help requests an hour. It is asked only about a request that would be stored, and it never changes the answer: past the cap, or if the limiter breaks or answers anything but `true`, the request isn't stored, the log has a warning, and the caller gets the usual thanks. A help request that can't be saved is logged and answered the same way. Size the cap for your busiest hour and watch the log. A host's own `rateLimit` keeps its three arguments and can count every call as a try.
- A help request is answered after `answerAfterMs`, whether or not it was stored, and the staff notice goes out after the answer. With Payload's lock on, tries at a locked account are recorded as failures, so sign-in help treats an address with an account and one without alike.

Tested: 248 tests on a real MongoDB in memory (single-node replica set), 70 of them new, including a site with transactions turned off and one with Payload's default lock, with the typecheck, the build and the leak check. Stub mailers throughout, and stand-ins for a database read or write that fails. 26 mutations of the new guards each fail a test, and the sign-in help cap tests (the last slot, a later request, two requests at once, an address with an account, a limiter that breaks or answers oddly, a save that fails) each fail against the earlier cap code. Not tested: a real site, real email, a real sign-in form or bot check, GraphQL sign-in, a tenant plugin beside `signInHelp.sites`, other databases, several server instances, a request save that fails after activation without transactions, answer times when the checks or the save outlast `answerAfterMs`.

## 0.3.1 (2026-11-28)

Shorter README and changelog. No code changes, and nothing for a host to do after 0.3.0.

Tested: the full suite (178 tests), the typecheck and the leak check. Not tested: a host app.

## 0.3.0 (2026-11-28)

This release includes security fixes, so a site on 0.2.0 should upgrade. It's a minor version: there are two new options, a sign-up request now takes at least 2 seconds by default, and a serverless host has to set one of the options. A `^0.2.0` range won't pick it up, so change the version yourself, then follow [the upgrade steps in the README](README.md#upgrading-from-020).

- **Breaking:** nothing on `signup-requests` can be unique. Remove `unique` from your fields and from any field or entry in `indexes` that your config or another plugin adds there, then drop the index from the database. A site whose config still has one won't start, and on MongoDB neither will one whose database still has one. The plugin also checks each sign-up request that gets past the mode, the human check and the site and address limits. On MongoDB it reads the collection's indexes too, refuses any unique one besides `_id` (a running site answers 500), and refuses if it can't read the list, so the database user needs `listIndexes`. Other databases' indexes aren't read: keeping them free of unique ones is up to you, and a request there can get 503 `checkFailed` while one is in place.
- A sign-up request that reaches the per-email step is answered after a set time, and the answer doesn't wait for the email. New option `answerAfterMs` (500 to 10000, default 2000), counted from after your checks. Saving still finishes before the answer.
- New option `waitUntil`, for serverless hosts, which keeps the host running until the email is sent. Without it, the log warns when an email is still sending at the answer.
- Handle the new `details` code. Details that can't be accepted get a `SignupError` with code `details`, and an email that can't be accepted gets `email`. The route answers 400. For failed field checks this replaces Payload's `ValidationError` from `submitSignup`, with the field errors still at `error.data.errors`.
- Every request, repeats included, needs complete, valid details. A request with a valid email and details is otherwise accepted or refused as before, apart from the unique rule above.
- Field hooks and validators on `email` and your `fields` run once more per request, so keep them free of side effects.
- The plugin's log lines give only an error's name and a code, from a fixed list. An unlisted name is logged as `Error` with no code.
- Requests for one address at the same moment get the usual answer. A save the database turns away because of another one runs again, up to ten tries. Inside your own transaction, retrying is up to you.
- **Inside your own transaction, treat any error `submitSignup` throws as the whole transaction lost.** If the save fails there, Payload rolls back the whole transaction, your earlier work included, and a later commit can appear to succeed with that work gone.
- The built-in rate limiter may refuse more than needed in a burst right at the limit. A custom `rateLimit` has to hold its limit when tries arrive together.
- The [README](README.md#what-it-does) lists the limits of the same-answer promise.

Tested: 178 tests on a real MongoDB in memory (single-node replica set), 117 of them new, with stub mailers and stand-ins for some failures and for other database adapters. SQLite had only a small probe outside the suite. Not tested: PostgreSQL, hosted or sharded MongoDB, several server instances, a real site, a real upgrade, real email or a real serverless host.

## 0.2.0 (2026-11-26)

- Fix: with `scopeField`, a sign-up link now works only on the site it was asked on. Showing a request (`readSignupRequest`, `GET /signup/details`) and confirming it match the request's site from `scopeFor` as well as the token. A link opened on another site, or where `scopeFor` gives no site or throws, gets the same `badLink` refusal as an unknown link. Without `scopeField` nothing changes.

  Tested: 3 new integration tests on a real MongoDB in memory with two made-up sites (the site is recorded; a link neither shows nor confirms on the other site, makes no account, and still works on its own; no site and a throwing `scopeFor` refuse). Not tested: a real multi-tenant site.

- New: `GET /api/signup/details?token=` returns `{ email, details: [{ name, label, value }] }` as JSON, for a site's own confirm page. It is `readSignupRequest` over HTTP: it only reads, so the link still works, and it shows only the email and the `confirmShows` fields (no ids, hidden or read-restricted fields, check-only answers or what checks set). Unknown, used and expired tokens get the same 400 `badLink`. Reads count against the `verify` rate limit. The built-in confirm page and `readSignupRequest` already did this in 0.1.1.

Tested: 3 new integration tests on a real MongoDB in memory (the verify limit answers 429 and a refused read leaves the link alone; safe fields only, same answer twice, the link still confirms after reading; the same refusal for unknown, used, expired and empty tokens). Not tested: a real site, a browser client reading the endpoint.

## 0.1.1 (2026-11-11)

- Fixed: `POST /api/signup/request` handed checks and the rate limiter a copy of the request without its headers, so a check that read them (Age Gate's) refused everyone with 503 `checkFailed`, and every visitor shared one "unknown" rate-limit count, which one person could use up for the whole site. Checks, limits, the human check and emails now get the request itself, and `verifySignup` too. Checks are typed to take the full `PayloadRequest` (checks that take less still fit). New: a check may return `setCookies`, which the endpoint sets on its response, refusals included, and `submitSignup` hands back for a site's own form. Tested with a real Payload and MongoDB in memory; not on a real site.
- Fixed: confirming through `POST /api/signup/verify` as a real REST request was refused with a 500 once a site had users, because the guard against signed-out account creation also caught Sign-up's own create. That create is now marked internal. Confirm checks and `readSignupRequest` get the request itself, and confirm checks' `setCookies` reach the verify response, refusals included.
- From the security read on d2e758a: the default address for rate limits is `x-real-ip` when present, else the last `x-forwarded-for` entry (the first could be faked to get a fresh count each time); pass `clientAddress` behind other proxies. A check's cookie must be printable ASCII and is refused (503) before anything is stored or emailed, not a 500 afterwards. Checks can no longer add headers through `req.responseHeaders`. The slower of two confirms of one link gets `badLink`, not a 500.
- **Checks again at confirm:** the new `confirmChecks` option runs when the person confirms, before the account is made, for what can change between asking and confirming (a domain blocked since, sign-up closed to a group). A check sees the stored details and the request's flag, never the check-only answers, which were never stored. A refusal declines the request: no account, the link stops working, and asking again changes nothing for the retention time. A check that breaks refuses for now and leaves the request as it was, so the same link works later. A check can also add a flag for staff and values for the account.
- The confirm page shows what was asked for before the password form: "You asked for an account as <email>", then the fields you list in the new `confirmShows` option. The default is none, only the email: a mistyped address sends the link to a stranger, so list only what's safe for a stranger to read. Hidden fields and fields with their own read access are never shown, even when listed. A dead link now says so straight away, not after someone has typed a password twice.
- `readSignupRequest(payload, { token }, req)` gives a site's own confirm page the same: `{ email, details: [{ name, label, value }] }`. It only reads, so the link still works. Check-only answers were never stored, and what checks set for the account isn't shown. A used, expired or made-up link gets `badLink`, and reads count against the `verify` rate limit.

Tested (confirm checks and the confirm page): 8 new integration tests, 3 of them for confirm checks, with each of their guards mutation-checked, and a security read with a mutation check: each of the new guards (the list, hidden fields, read access, escaping, the rate-limit count) fails a test when removed. Not tested: a real site or real email.

## 0.1.0 (2026-11-10)

First version: four modes (open, approval, invite-only, closed) switched in the admin; requests with your own fields, checks and check-only answers; email confirmation where the person chooses their password, so the account is made only by the address's owner; a disabled account until approved; `access.manage` required; staff decide in the admin, singly or in bulk; the same answer for every address; rate limits (yours, or a built-in one with hashed keys); no signed-out account creation once a site has users; 90-day retention.

Tested: 28 integration tests on a real MongoDB in memory, and an independent security read (its two required fixes are in). Not tested: a real site, real email, a tenant plugin with `scopeField`.
