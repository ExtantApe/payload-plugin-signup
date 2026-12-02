# 0001: Gaps found switching the first site to Sign-up

- **Status:** proposed, 2026-12-01 (task K969). Design only; no code yet.
- **Applies to:** 0.4.0. The work below is numbered 0.5.0, because two items change what existing sites see (items 5 and 8).
- **First ADR here.** Earlier decisions are in [docs/decisions.md](../decisions.md). This file uses Context, Decision per item, Tests, Docs and Size.

## Context

The first site is moving from its own sign-up code to this plugin. Its review listed things the plugin can't do yet. Each item below gives the option or function, its exact signature, how it behaves, what happens when something goes wrong (always the safer outcome), and the tests a builder writes with it. Item numbers follow the site's list; 6 and 7 were settled elsewhere and aren't part of this.

Rules every item keeps, from earlier decisions:

- The request form gives the same answer, after the same `answerAfterMs`, for every address that reaches the per-email step. Nothing added here may change the status, body, headers, timing or later answers depending on an address's state.
- A host function that throws or answers oddly refuses, or falls back to the plugin's own behavior. Logs carry only the error's name and code (`safeError`), never an address, a path the host returned, or a user's details.
- Children use these sites. Anything that touches whether an address is held, or has an account, is treated as kids' safety and is always tested.

One refactor makes items 2, 3 and 8 safe together: the per-address decision in `submitSignup` (the three lookups, then `hasAccount`, `nothing` or `verify`) moves into one internal function, `addressOutcome(payload, rq, email, { held })`, used by both `submitSignup` and `resendSignup`. The two paths then can't drift apart.

## 1. Where the person goes after confirming: `afterConfirm`

```ts
afterConfirm?: (args: { user: Record<string, unknown>; status: 'pending' | 'active'; req: PayloadRequest; payload: Payload }) =>
  string | null | undefined | Promise<string | null | undefined>
```

**Behavior**

- Called once per successful confirm, after the confirm's transaction has committed and after automatic approval has run, so `status` is final. Never called for a refusal (`badLink`, `hasAccount`, `refused`, `checkFailed`, `password`, `busy`).
- `user` is the account read back with `depth: 0`. Payload's own read strips the password hash and salt; the builder confirms that in a test.
- The answer must be a same-site relative path. The plugin checks it with a new internal `localPath(value): string | null`, which accepts a value only when all of these hold:
  - it is a string of 1 to 2048 characters;
  - it starts with exactly one `/`, and its second character isn't `/` or `\`;
  - it has no `\` and no ASCII control characters or spaces anywhere;
  - `new URL(value, 'http://site.invalid')` keeps the origin `http://site.invalid`.
  It returns the normalized `pathname + search + hash`, which is what is sent.
- `POST /api/signup/verify` from the plugin's page: a valid path gets `303 See Other` to that path, with `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and any cookies the confirm checks set. Otherwise the plugin's own "You're in" or "Thanks, you're on the list" page, as today.
- JSON `POST /api/signup/verify` and `verifySignup`: the result gains `next?: string`, present only for a valid path. The site's own page decides whether to follow it.

**When something goes wrong:** a throw, a rejection, `null`, `undefined` or a value `localPath` refuses gives the plugin's own page and no `next`. A refused value is logged as "signup: afterConfirm gave a path that isn't a same-site relative path", without the value. The confirm itself has already committed and is never undone.

**Tests**

- Valid paths pass through: `/welcome`, `/welcome?x=1#top`, `/a/b`, and a path with encoded characters (`/%2F%2Fx`) stays on the site.
- Refused, each giving the plugin page and no `next`: `//other.example`, `/\other.example`, `\\x`, `https://other.example/`, `javascript:alert(1)`, `mailto:a@b.c`, `welcome` (no leading slash), `''`, `' /a'`, `/a\nb`, `/a\tb`, a 2049-character path, a number, an object, `null`.
- A throw and a rejected promise give the plugin page; the request is still `pending` or `active` as it would be without the option, and the log line has no path.
- HTML confirm with a valid path answers 303 with the three headers and the confirm checks' cookies.
- `status` is `active` in open mode, `active` after automatic approval, and `pending` in approval mode without it.
- Not called for each refusal listed above (a spy counts zero calls).
- `user` has no `hash`, `salt` or `password`.

## 2. Holding an address: `holdAddress`

```ts
holdAddress?: (email: string, args: { scope: ID | null; req: PayloadRequest; payload: Payload }) => boolean | Promise<boolean>
```

`email` is the normalized address. `scope` is the request's site with `scopeField`, else `null`.

**Behavior**

- Called inside the same-answer path of `submitSignup`: after the per-email limit, once per request (outside the write-conflict retry loop), before the transaction opens, and inside the `answerAfterMs` window.
- A held address goes through the same three lookups as any other, and then `addressOutcome` returns `nothing`: no request is created or replaced, no email is sent, `waitUntil` is called as usual, and the answer is `RECEIVED` at `answerAt`. The visitor's response is the same in every byte that the plugin controls.
- An earlier open request for a held address is left as it was. Confirming it is covered below.
- `verifySignup` calls it again with the stored request's email and scope, inside the confirm's transaction before any account is made. Held: the answer is `badLink`, word for word the expired-link answer, and the request is left untouched, so lifting the hold lets the same link work until it expires.
- `resendSignup` (item 3) calls it too. Held: no new link and no email.
- `readSignupRequest` and `GET /signup/details` don't call it. They show only what the link already shows, and confirming is where it counts.

**When something goes wrong:** only exactly `false` lets the address through. `true` holds it. Anything else, a throw or a rejection, holds it too, logged by error name as "signup: holdAddress didn't answer true or false, so the address was held". Nothing in the log names the address.

**Tests** (kids' safety: always kept)

- Held new address: no request row, no email, answer `{ ok: true, message: RECEIVED }`, status 202, same headers as an unheld new address.
- Held address with an account, with a waiting account and with a declined request: each gets no email and the same answer.
- Same treatment: for a held and an unheld address, compare the endpoint's status, JSON body and header names and values (cookies from checks aside), and assert both answers arrive no sooner than `answerAfterMs: 500` and within the same tolerance used by the existing timing tests.
- Same work: spy on `payload.find` and `payload.count` for the users and requests collections and assert the same number of calls, in the same order, for held and unheld addresses.
- `waitUntil` called once for a held request, as for any other.
- Odd answers hold: `undefined`, `1`, `'no'`, an object, a throw and a rejection each give no row and no email, and one log line with no address in it.
- Held at confirm: `badLink` with the same message and status as an expired link, no account made, the request unchanged; after the hold is lifted the same link confirms.
- Called once per request even when the save retries after a write conflict.
- An earlier open request for a newly held address isn't replaced, and its link still can't be confirmed while held.
- Not called for requests turned away earlier (mode, human check, limits, checks, bad details), so their refusals are unchanged.

## 3. Sending a new link: `resendSignup` and an admin button

```ts
resendSignup(payload: Payload, requestId: ID, req?: Req): Promise<{ ok: true; message: string }>
```

Exported from the package for host server code, and behind a new endpoint `POST /api/signup/resend` with `{ id }`, which the admin button calls.

**Behavior**

- Only a request with status `unverified` gets a new link. Any other status throws `SignupError('notUnverified', 'Only a request that hasn't been confirmed yet can get a new link.', 409)`.
- The same refusals as the original send, in the same order where they apply: the mode (`closed`, `inviteOnly`, 403), the site-wide limit (`site`, 429 `busy`), then the per-email limit (`email`). Past the per-email limit, nothing is sent and the answer is the usual one, as in `submitSignup`. Resends count against the same `email` and `site` limits as requests, so a resend can't add to an address's hourly emails.
- Then `holdAddress`, then `addressOutcome` with the stored email: an account now on the address sends `alreadyHasAccount` (item 8) and leaves the request; a decline or a hold does nothing; otherwise a new token replaces `tokenHash`, `tokenExpires` is set from `linkHours` (item 5), the earlier link stops working, and the `verify` email goes out with the stored locale and scope (item 4).
- Answered after `answerAfterMs` through the same `answerOnTime`, with the email in the background and `waitUntil` as usual.
- **Staff see the reason (owner choice, 2026-12-01).** The button is for managers only, so the answer says what happened: "A new link is on its way.", "Not sent: this address already has an account (they were told)." , "Not sent: this address is held." or "Not sent: this request was declined." This is the one place a held address is visible, and only to a manager who passed `isManager`. The public form still gives its single answer. Host server code that calls `resendSignup` gets the same specific message, so a host must not pass it on to a visitor.
- **The endpoint** is for managers only: `isManager` must answer exactly `true`, otherwise 403 `forbidden`. It finds the request with `overrideAccess: false` and the manager's `req.user`, so a tenant plugin's access applies, and a request the manager can't read answers 404 `notFound`, the same as one that doesn't exist. It doesn't call `scopeFor`, since the admin may run on another host; the request keeps its stored scope.

**The button**

- A `ui` field on the requests collection, `resendLink`, with `admin.components.Field` pointing at a new client export, `@extantape/payload-plugin-signup/client#ResendLinkButton`. Shown only while the request is `unverified`; otherwise the field renders nothing.
- A native `<button type="button">` with the visible label **Send a new confirmation link**, so Enter and Space work with no extra code. A short line below it, tied to the button with `aria-describedby`: "The earlier link stops working."
- While sending, `aria-disabled="true"` and a second click is ignored. Focus stays on the button throughout.
- A visually present status line with `role="status"` (polite) announces the result: the answer's message on success, and for a refusal the endpoint's message (for example "Not sent: too many sign-up emails right now. Try again in an hour."). A failed network call uses `role="alert"`.
- Colors come from Payload's admin theme variables, so contrast follows the admin's light and dark themes. No color carries meaning on its own.
- Hosts regenerate Payload's import map once after upgrading (`payload generate:importmap`). This is the plugin's first admin component; until now staff used Payload's own screens only (decision of 2026-11-10). That decision still holds for deciding requests.

**When something goes wrong:** every limiter or mode read that fails refuses, as in the original send. A `holdAddress` that answers oddly holds. A failed save leaves the old link and expiry as they were, and throws.

**Tests**

- Unverified request: new token, old link gives `badLink`, new link confirms, verify email sent once with the new URL and `linkHours`.
- Each other status (`pending`, `approved`, `declined`) gives 409 `notUnverified` and changes nothing.
- Mode `closed` and `invite-only` refuse as `submitSignup` does.
- Site and email limits: refused or silent exactly as `submitSignup`, and a resend uses up one of the address's three emails an hour (a request then a resend then two more: the fourth sends nothing).
- A limiter that throws refuses.
- Held, an account now on the address, and a decline: each gives its own message to the manager, no new token, and for the account case only the `alreadyHasAccount` email. A non-manager gets 403 and learns nothing about holds.
- Answered no sooner than `answerAfterMs`; `waitUntil` called once.
- Endpoint: signed out, a non-manager and a manager rule that answers `1` or throws each get 403; a manager gets 202; an unknown id and a request outside the manager's tenant both get the same 404.
- Button (rendered with Testing Library in jsdom): has the accessible name "Send a new confirmation link" and the description; activates with Enter and with Space; sets `aria-disabled` while sending and ignores a second click; the status region announces the message; a network failure is announced through `role="alert"`; focus stays on the button; renders nothing for a request that isn't `unverified`.

## 4. The request's locale and scope in every email and notice

**Behavior**

- New field on `signup-requests`: `locale`, a text field, `maxLength: 35`, read-only in the sidebar. It stores the visitor's locale at the time of asking, from `req.locale` when Payload localization is on and the value is one of `config.localization.locales`, else `req.i18n.language` when it is one of `config.i18n.supportedLanguages`, else `null`. A value outside those lists is stored as `null`, never as typed.
- The scope is what the plugin already stores in `scopeField`, or `null` without one. No new field.
- `EmailContext` gains `locale: string | null` and `scope: ID | null`, so every `emails.*` function gets both:
  - `verify` and `alreadyHasAccount` at asking: the values worked out for that request;
  - `verify` on a resend, `pending`, `approved` and `declined`: the values stored on the request, never the confirming or deciding visitor's.
- `StaffNotice` gains `locale: string | null` and `scope: ID | null`. For a sign-up request they come from the stored request; for a sign-in help request, the locale is worked out the same way from the help request's `req`, and the scope is its `site`. A `notifyStaff` function and `emails.staffNotice` both get them.
- `onApprove` gains `scope: ID | null`, read from the stored request, on every approval path, open mode included.

**When something goes wrong:** an unknown or unreadable locale is `null`, and the default emails stay in English. The scope never comes from the deciding request.

**Tests**

- Localization on: a request with `?locale=fr` stores `fr`; an unlisted locale stores `null`; without localization, `req.i18n.language` is used.
- Each of the six email functions is called with the stored `locale` and `scope`, using stubs that record their context: `pending` after a confirm made from a request with a different locale still gets the stored one; `approved` and `declined` after a staff decision made by an admin in another locale get the stored one.
- `notifyStaff` as a function and as a list both get `locale` and `scope`, for a request and for a help request.
- With `scopeField`, `onApprove` gets the site from `scopeFor` in open mode, approval mode and automatic approval; without it, `scope` is `null`.
- `locale` over 35 characters can't be stored.

## 5. How long a link works: `linkHours`

```ts
linkHours?: number // whole hours, 1 to 168, default 48
```

**Behavior**

- Sets `tokenExpires` for new requests and resends, and the `hours` given to the `verify` email.
- Checked at startup: a whole number from 1 to 168, else the plugin throws "Sign-up: `linkHours` must be a whole number of hours from 1 to 168."
- `verifyHours`, the existing option, becomes a deprecated alias with the same check. Both given and different: startup throws. Today `verifyHours` isn't checked at all, so a site with a value outside 1 to 168 will now fail to start; the changelog says so.

**When something goes wrong:** a bad value stops the site at startup, before any link is made.

**Tests**

- Default 48: `tokenExpires` is 48 hours after asking, and the email says 48.
- `linkHours: 168` accepted; `0`, `169`, `1.5`, `-1`, `NaN`, `'48'` each throw at startup with the message.
- `verifyHours: 24` alone still works; `verifyHours: 24, linkHours: 24` works; `verifyHours: 24, linkHours: 48` throws.
- A link past its hours gives `badLink`; a resend after expiry gives a working link for `linkHours` more.

## 8. What an existing account is told: `emails.alreadyHasAccount`

```ts
alreadyHasAccount: (ctx: EmailContext & { signInURL: string; resetURL: string; account: { status: 'active' | 'pending' } }) => Email | Promise<Email>
```

**Behavior**

- Today a request for an address whose account is still waiting for approval sends nothing. With this change, `addressOutcome` returns `hasAccount` for both states, and the email function is told which, through `account.status`, so it can say "you already have an account" or "your request is already waiting". The default email covers both.
- Only the status is passed. No other part of the account reaches the function.
- The visitor's answer is identical for an active account, a waiting account, a new address and a held one: same status, body, headers and timing, as today.

**When something goes wrong:** an email that fails to build or send is logged, as now, and the answer doesn't change. An account whose `signupStatus` is missing counts as `active`, as it does at sign-in.

**Tests** (kids' safety: always kept)

- Active account: one email, `account.status` is `active`. Waiting account: one email, `account.status` is `pending`.
- The context carries only the documented keys (a test lists them), with no user id, name or other account fields.
- Endpoint answer for an active account, a waiting account and a new address: same status, JSON body and headers, both no sooner than `answerAfterMs`.
- Same lookups in the same order for all three (the spy from item 2).
- A thrown email builder is logged by name and the answer is unchanged.

## 9. A read-only count of failed sign-ins: `recentFailureCount`

```ts
recentFailureCount(payload: Payload, email: unknown, sinceMs: number): Promise<number | null>
```

`sinceMs` is a point in time, in epoch milliseconds (`Date.now() - 15 * 60_000`, say).

**Behavior**

- Counts the `failure` records for the typed address (normalized and keyed as `recordSignInFailure` does) with `at` after `sinceMs`. Runs aren't counted.
- Records older than 7 days are pruned and never counted, so a `sinceMs` further back counts from 7 days ago.
- It only reads: no write, no rate limit asked, no log line on success.
- Exported from the package index for host server code. It is never wired to an endpoint, a hook's answer or anything a visitor can reach over HTTP, and the plugin's own code doesn't call it.
- An empty or unusable address gives `0`, as `needsStepUp` does.

**When something goes wrong:** sign-in help off, or a `sinceMs` that isn't a finite number, throws a plain `Error` at the call, since both are mistakes in the host's code. A `sinceMs` in the future throws too. A record that can't be read gives `null`, logged by error name; the README tells hosts to treat `null` as a high count.

**Tests**

- Three failures, one older than `sinceMs`: answers 2. A run record isn't counted.
- `sinceMs` 30 days back counts only the last 7 days.
- Writes nothing: the failures collection's count is the same before and after, and the attempts collection is untouched.
- With sign-in help off it throws; `NaN`, `Infinity`, a string and a future time each throw.
- A read made to fail answers `null`, with one log line naming only the error.
- Not reachable over HTTP: the finished config's endpoints are exactly the documented list (method and path, with and without `signInHelp`), and a source test asserts `endpoints.ts`, `collections.ts` and `plugin.ts` don't import it.

## Two checks that need no new option

- **Local API user creation keeps working.** With users already present, `payload.create({ collection: 'users', data, overrideAccess: true })` with no `req.user` succeeds and the account's `signupStatus` is `active`. The same with an explicit `req` whose `payloadAPI` is `local`. A signed-out REST create is still refused with 403 in the same suite, so the test shows both sides of the rule.
- **`onApprove` gets the site at open sign-up.** In open mode with `scopeField` and `scopeFor`, confirming calls `onApprove` once, before the account is active, with `scope` equal to `scopeFor`'s answer at asking and `request[scopeField]` equal to the same value. A test also confirms on a host whose `scopeFor` would answer a different site at confirm time, and `onApprove` still gets the stored one. (This already holds for `request[scopeField]` in 0.4.0; the test pins it, and item 4 adds `scope`.)

## README and CHANGELOG

**README**

- Status line: 0.5.0, what was tested and what wasn't, in the same style as now.
- What it does: a line each for `afterConfirm`, `holdAddress`, resending from the admin and `linkHours`. The same-answer bullet adds that a held address gets the same answer and nothing is sent, and that a waiting account now gets the existing-account email.
- New section "After confirming" with the path rules from item 1 and the JSON `next`.
- New section "Holding an address", stating that only `false` lets an address through and that a held link answers like an expired one.
- New section "Sending a new link", covering the function, the endpoint, the button, the import-map step, the limits it shares and its accessibility.
- Emails: the `locale`, `scope` and `account` context, and that later emails use the request's stored values.
- Sign-in help: `recentFailureCount` in the functions table, with the `null` rule and "server code only".
- Endpoints table: `POST /api/signup/resend`. Error codes: `notUnverified`, `forbidden`, `notFound`.
- Upgrading from 0.4.0: rename `verifyHours` to `linkHours` and keep it within 1 to 168; regenerate the import map; expect an existing-account email for waiting accounts; build the new `locale` field's column on SQL.

**CHANGELOG** (0.5.0)

- Changes to existing behavior: waiting accounts now get the existing-account email; `verifyHours` is checked and deprecated for `linkHours`; the requests collection has a new `locale` field and a new admin button.
- New: `afterConfirm`, `holdAddress`, `resendSignup` with `POST /api/signup/resend` and its button, `locale` and `scope` in email and notice context, `scope` for `onApprove`, `linkHours`, `recentFailureCount`.
- Ends with what was and wasn't tested, as each entry does. `docs/decisions.md` gets a dated entry for each choice above, and `docs/test-audit.md` maps the new promises to their tests.

## Size

| Item | Size | Why |
| --- | --- | --- |
| `addressOutcome` refactor | hours | Moves existing code; current tests prove nothing changed |
| 1 `afterConfirm` | hours | One option, one checker, two answer shapes |
| 2 `holdAddress` | days (about 1) | Three call sites and the sameness tests |
| 3 `resendSignup` and button | days (2 to 3) | New endpoint, first client component, package `exports` for `/client`, jsdom tests |
| 4 locale and scope | hours to 1 day | New field, six emails and two notice shapes to thread through |
| 5 `linkHours` | hours | Startup check and the alias |
| 8 `alreadyHasAccount` state | hours | Small change, but sameness tests are required |
| 9 `recentFailureCount` | hours | One read and its endpoint test |
| Two checks | hours | Tests only |

About a week of building in all, with item 3 the largest.

## Decided by the owner (2026-12-01)

1. Item 8: an address whose account is still waiting gets the existing-account email, worded for a waiting request ("Yes, send it").
2. Item 3: staff pressing the button see the reason, held addresses included ("Show the reason").
3. Item 2: a held address at confirm answers like an expired link and the request is dropped, so lifting the hold lets a new request continue ("Expired-link answer, drop request").
