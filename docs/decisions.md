# Decisions

Dated decisions for this repo, newest last.

- 2026-11-10: created from the standard repo starter kit.
- 2026-11-10 (owner): change invite-only to requesting an account. People give the details the site needs, in its format, and get a disabled account. Staff approve whoever they want until Friday, when requests are turned off. Account requests and guardianship should each be their own plugin. He chose "Yes, as a plugin now" and, for retention, "90 days".
- 2026-11-10 (owner): doing it right matters more than the dates. Monday 11-16 and Friday 11-20 are targets; anything not right by the Sunday freeze slips.
- 2026-11-10: named Sign-up (`payload-plugin-signup`) rather than Access Requests, because it runs all four modes, not only requests. The owner confirmed it the same day. He also agreed the design calls below.
- 2026-11-10: design calls.
  - People choose their password at sign-up. The account exists from verification, disabled, and only active accounts sign in.
  - "Waiting for approval" is said only after the password matched (Payload runs beforeLogin after the password check).
  - Staff decide by changing Status in Payload's own edit and bulk-edit screens. These are accessible already, and need no custom admin code.
  - Declining deletes the account.
  - A decline stands for its retention time: asking again in that time changes nothing.
  - A repeat request before verifying replaces the earlier one, so nobody can hold an address by asking first.
  - Approved requests are deleted after 90 days too, since the account is then the record.
  - The email link shows a button instead of verifying on open, because mail scanners open links.
  - Once a site has users, signed-out API account creation is refused.
- 2026-11-10 (with the first site): the age gate is its own plugin, built separately. Sign-up only runs the checks it's given, and passes check-only `answers` that are never stored.
- 2026-11-10 (owner), a standing rule: plugins are agnostic and independent of each other, and work well together. Always build with the best architecture first, never just the fastest. Sign-up follows it: the age gate is a separate plugin, plugged in through `checks`.
- 2026-11-10 (independent security read), two required fixes, both done:
  - **Who manages sign-up:** the default was any signed-in user, so any member (a child included) could read the queue, decide requests and open sign-up. Now `access.manage` is required, and the plugin won't start without it. `signupStatus` is readable only by the account and by managers, and checks' `userData` is never shown in the queue.
  - **Setting up an account under someone else's address:** the password used to be chosen when asking, so whoever asked with a parent's address got the account once the parent pressed Confirm. Now nothing is made when asking. The person with the inbox chooses the password on the confirm page, and the account is made then. This replaces "people choose their password at sign-up" above. Unconfirmed requests no longer have accounts, so there's no `unverified` account status.
  - Also taken from its recommendations:
    - the same lookups in every case, against timing;
    - requests with no address count under "unknown";
    - the README notes the spoofable `x-forwarded-for` default and the cheap site-wide block, and suggests `verifyHuman` on public sites.

## 2026-11-10: standing rules from the owner

- Build it right: agnostic plugins with optional adapters, best architecture first. This repo imports no other plugin from this set.
- This repo is public, with limits on CI minutes.
- The name "Sign-up" is approved (2026-11-10).
- No plugin-family tags yet. None are in `package.json` keywords.

## 2026-11-10: 0.1.1, show the request on the confirm page

- Asked for in the first site's review: people should see what they're confirming. `readSignupRequest` only reads, so mail scanners opening the link stay harmless, and a dead link is reported before the password form.
- It shows only the fields a site lists in `confirmShows`, none by default, and never hidden fields, fields with read access, `userData` or check answers. The security read on c533927 (a subagent, using the plugin security checklist) found the first version showed every field. A child who mistypes their address would have shown their details to the owner of that inbox. Kids first, so it's opt-in. The first site should list `name` at most.
- It's on the `confirm-details` branch, not main, because the owner's publish of main is 0.1.0, the code the security read approved (8feec5d). 0.1.1 merges and goes through the staged Release workflow after 0.1.0 is on npm, with a pre-publish security read first.
- 2026-11-10: checks can run again at confirm through a separate, optional `confirmChecks`, not by re-running `checks`: check-only answers are never stored, so the request-time checks couldn't see them again. A refusal at confirm declines the request (committed before the person is told); a check that throws refuses for now and leaves the request and its link as they were.
- 2026-11-10 (security read, approved at 9bb0dfd): two edge cases are accepted and fail safe. Without transactions (no replica set), two confirms at the same moment with a check that answers differently could let the second overwrite the first's decline; and inside a caller's own transaction the decline commits only when the caller commits. Neither makes an account past a refusal. Site checks at asking now log only the error's name, as confirm checks do, so a check's error text (which could carry an answer) never reaches logs.

## 2026-11-11: which address the rate limits count (security read on d2e758a)

- The default `clientAddress` is `x-real-ip` when present, then the **last** `x-forwarded-for` entry. It used to be the first entry.
- Why the last: a proxy that appends to `x-forwarded-for` adds the address it saw at the end. Everything before that came from the visitor's own request and can say anything, so counting by the first entry let one person make a fresh rate-limit count per request. Behind exactly one trusted proxy, the last entry is the only one that proxy vouches for. With more proxies, the right entry is further left, and only the site knows how many there are, so those sites pass `clientAddress`.
- Why `x-real-ip` first: hosts like Vercel set it themselves and overwrite what the visitor sent. Where nothing sets it (no proxy), a visitor can send it, as they can `x-forwarded-for`; the README says to pass `clientAddress` there.
- Also from the same read: a cookie from a check must be printable ASCII, checked before anything is stored or emailed; checks can't add headers through `req.responseHeaders`; and the slower of two confirms of one link gets `badLink`, not a 500.
- 2026-11-13: moved to the ExtantApe GitHub organization and the `@extantape` npm scope at the same version. EXTANT APE owns its reusable tools and licenses them to the platform. The earlier package name is deprecated with a pointer here, and GitHub redirects the old repository address.
- 2026-11-16 (task K3): the JSON read is `GET /signup/details?token=`, a thin wrapper over `readSignupRequest`, so the page, the function and the endpoint can't differ. It reuses the 0.1.1 refusal (`badLink` for unknown, used and expired) and the `verify` rate limit. The token is looked up by keyed hash, as confirming does. No new option: `confirmShows` still decides what is shown.

## 2026-11-27 (task K891): answer time, logs and the built-in limiter

- A request that reaches the per-email step is answered after `answerAfterMs` (default 2000, 500 to 10000). The clock starts after the site's checks.
- Saving finishes before the answer, so a request that couldn't be saved is never answered as taken. If saving outlasts the time, the answer waits. The email is never awaited.
- `waitUntil` is an option the site provides, so the plugin depends on no host. It is called for every request that reaches this step, whatever the outcome.
- Logs repeat only an error's name and code, and only ones on a fixed list. Messages, stacks and other properties are left out. The cost is less detail when debugging, and an error class or code not on the list is harder to place.
- The built-in limiter needs no new field or collection. It may refuse more than needed in a burst right at the limit, which is accepted because it only ever refuses more. A refused try that can't be removed stays counted for the hour.
- Numbered 0.3.0: new options, a visible change in how long a request takes, and a step for serverless hosts.
- Email and details are checked before the address is looked up. The check comes after the site's checks and the scope, so their refusals and cookies are as before, and it doesn't use up the email limit. A request with a valid email and details ends as before. A repeat must include every required field.
- The check uses Payload's own field steps and, with transactions, a write that is always rolled back and runs no collection hooks, so the plugin keeps no copy of the database's rules. Without transactions nothing is written, and MongoDB gets a cast check only. This is a known limit, as are rules that depend on stored data.
- A save turned away by a write conflict runs again, up to ten tries, only when the plugin owns the transaction.
- 2026-11-27: nothing on `signup-requests` may be unique. The plugin throws at startup and on each request if the config asks for it, checked on the finished config so another plugin's additions count. The cost is that a host with a unique field has to change it and drop the index. A host's own validators and hooks stay its responsibility.
- Inside a caller's transaction, the test write runs only on MongoDB. The check mustn't change or roll back the caller's work.
- 2026-11-27: on MongoDB the unique rule is also checked against the collection's real indexes, at startup and on each request. Every index but `_id` (or a clustered one) that is unique or has `prepareUnique` is refused, whatever its fields, collation or filter, hidden ones included. A list that can't be read refuses too. A collection that doesn't exist yet passes. The list isn't cached. It is read from the primary and outside any transaction. Other adapters' indexes aren't read: that is a documented limit, and no partial check stands in for it.
- The config walk reads each block once.
- 2026-11-27: the per-request unique check runs after the mode, the human check and the site and address limits, and before the email is read, any site check and any lookup or write by address. This replaces "on each request" in the entries above. A request turned away earlier reads no indexes and gets its usual refusal, so the number of index reads and of this check's log lines stays within the limits. Startup checks as before.

## 2026-11-29: automatic approval and sign-in help (the first site's decision, 2026-11-28)

- The first site's direction, 2026-11-28: "merge the site's later features back into the plugins". Sign-up takes that site's plain account request, in place of its own open and approval flows, and sign-in help lives in Sign-up. Requests for extra roles stay in that site. Invitations are a separate plugin, later.
- Automatic approval is a function the site passes (`autoApprove`), so the plugin holds no site's rules. It runs after the confirm has committed, and approves by saving the request as staff do, with no user. That keeps one approval path, and a failure leaves an ordinary waiting request.
- It fails closed. Only exactly `true` approves. A flagged request is never put to the function. Inside a caller's transaction it isn't tried, because a failed approval there would roll back the caller's work.
- Staff are told only when something is left for them (`notifyStaff`). The default email carries the reason and a link, and nothing about the person, because the list may be a shared inbox.
- Sign-in help is off unless set, so an upgrade adds no collections to a site that doesn't want them.
- Failures are recorded against the typed address from Payload's REST login, through the collection's `afterError` hook, and only for the error Payload gives a wrong password and an unknown address alike. Payload runs no hook for a failed Local API sign-in, so a site's own form calls `recordSignInFailure`.
- The record is a Payload collection, so it works on any adapter. It has no expiry index: `pruneSignupRequests` deletes rows after 7 days, and reads ignore older rows either way.
- Accounts never lock here. `needsStepUp` only answers, and the check is the site's. Payload's own `maxLoginAttempts` is left as the site set it.
- A help request is stored only for an address that would be offered help, and no account is looked up. A record that can't be read refuses the request with `unavailable`, since a thanks would promise help nobody was asked for.
- With `scopeField`, the plugin scopes help requests itself through a required `signInHelp.sites`, and keeps the site in its own text field. Sign-up requests still rely on a tenant plugin for this. The difference is deliberate for now: a help request holds an address someone typed, and a forgotten tenant setting would have shown it to every site's managers.
- Open, for the owner: whether sign-up requests should get the same built-in site scoping, and whether sign-in help should later be on by default.

## 2026-11-29: transactions, approval order and limits

- The plugin refuses to start without database transactions unless the host sets `allowWithoutTransactions: true`. Approving, declining and confirming each write more than one document, and failing closed is the safer default. The opt-out is by name so it can't happen by accident.
- `onApprove` runs before the account is activated, on every approval path. Without transactions, the account is activated by the requests collection's afterChange, after the request is saved as approved, and a failed activation sets the account and the request back to waiting. With transactions, activation stays inside the same transaction as before. `decide` still activates by itself inside a transaction, so code that calls it keeps working.
- `clientAddress` defaults to none. Headers are read only when the host passes a function it trusts, such as `addressFromProxyHeaders`. Without an address the per-address limits are skipped, since a shared count would let one visitor close a form for everyone, and the site-wide limits hold. This changes released behavior, and the changelog says so.
- Help requests get a site-wide limit (`helpSite`, 20 an hour) and staff notices a site-wide cap (`staffNotice`, 30 an hour). Past the cap a notice is logged and skipped. The admin list is the record, so nothing is lost.
- The `helpSite` cap bounds what is stored and is never shown to a caller. It is asked only about a help request that would be stored; past it, or if the limiter breaks, the request isn't stored, the log has a warning, and the answer is the usual thanks. A help request that can't be saved is handled the same way. Nothing a caller sees, then or later, may depend on whether a request was stored. The cost is that a request past the cap is dropped without telling the person, so hosts size the cap for their busiest hour and watch the log. `rateLimit` keeps its three arguments.
- A help request is answered after `answerAfterMs`, stored or not, with the staff notice sent after the answer, reusing the sign-up form's timing code.
- With Payload's lock on, the lock's error at sign-in is recorded as a failure, like a wrong password. Payload's own sign-in answer still differs for a locked account; that is Payload's and is documented.
- `autoApprove` isn't given `userData`. The README tells hosts to flag minors in their checks or to read the account inside the rule.
- 2026-12-01 (owner, K969): staff who resend a link are told the reason ("held", "has an account", "declined"). A held address at confirm answers like an expired link and the request is dropped. A waiting account gets the existing-account email.
- 2026-12-01: `resendSignup` finds the request by id with the plugin's own access, and the endpoint first reads it as the signed-in manager, so a tenant plugin's read rule applies and an unreadable request answers 404 like a missing one.
- 2026-12-01: the held check at confirm runs before the account check, so a held address shows nothing about accounts. The path from `afterConfirm` is checked twice (shape, then after parsing against a made-up origin), because a path can parse to a protocol-relative one.
- 2026-12-01: the resend admin button is built (K969) and then revised after an accessibility review. `ResendLinkButton` comes from the new `./client` export and sits on the requests collection as a `ui` field named `resendLink`, right after `status`. A `ui` field takes no description, so the button prints "Sends a new link. The old one stops working." itself. Payload passes no props to a `ui` field, so it reads the id with `useDocumentInfo` and the address and status with `useFormFields` from the host's `@payloadcms/ui` (an optional peer dependency; tests alias it to a stub and mock the hooks). Nothing reads `window`, so server and first client render match. It shows only for `unverified` requests, else a plain note. While sending it uses `aria-disabled` and keeps the address in its text, so focus and screen-reader context stay put; a ref blocks a second send. The status and alert regions are always in the page and filled in, so screen readers announce them. Staff see the endpoint's reason word for word; a 202 answer starting with "Not sent" is labeled not sent. Hosts regenerate the import map with `payload generate:importmap`; `react` is a peer dependency (`>=19`).

