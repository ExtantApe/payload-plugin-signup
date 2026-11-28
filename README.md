# payload-plugin-signup

Sign-up for Payload: open, approval, invite-only or closed, switched in the admin. Requests are verified by email and wait as disabled accounts for an approve or decline. The request form is built not to tell whether an address has an account; [its limits are below](#what-it-does).

**Status:** 0.3.0 is the latest release, on npm as `@extantape/payload-plugin-signup`. It answers each sign-up request after a set time, checks a request's details before the address is looked up, and refuses anything unique on sign-up requests. A site on 0.2.0 should read [Upgrading from 0.2.0](#upgrading-from-020). 0.2.0 added a JSON endpoint that reads a request's details by its confirm token, and with `scopeField` a sign-up link works only on the site it was asked on. 0.1.1 brought the confirm page's details, checks again at confirm, the request itself handed to checks, and cookies from checks. 178 tests pass against a real MongoDB (in memory, single-node replica set) on Payload 3.92: every mode, confirming, approving and declining, that nobody can set up an account under someone else's address, the same answer after the set time with a mailer that is quick, slow, failing or stuck, logs that leave out the error's message and details, bursts of tries and requests made at the same moment, details that can't be accepted getting the same refusal for every state of an address, refusals that fail closed (at asking and at confirming), rate limits (including through the real endpoints), what staff and members can and can't see or change, rollback, and retention. An independent security read found two problems before release, both fixed and tested (see [docs/decisions.md](docs/decisions.md)). Nothing has run on a real site yet, and no real email has been sent: the tests capture email. Integration into a real site is next.

## What it does

- **Four modes**, chosen in **Sign-up settings** in the admin and in force at once, with no deploy:
  - **Open:** anyone who confirms their email gets an account.
  - **Approval:** a confirmed request waits as a disabled account until staff approve or decline it.
  - **Invite only:** the form refuses, with your message. Accounts come from your own invitations.
  - **Closed:** the form refuses, with your message.
  `SIGNUP_MODE` (or the `forceMode` option) locks the mode from configuration. Anything unreadable or unknown counts as closed.
- **A request** has an email and your own fields (plain Payload fields, so Payload validates them and the admin shows them). No account and no password yet. Sign-up emails a link. Opening it shows a short form: the person chooses their password and presses "Confirm my email". Opening the link alone changes nothing, because mail scanners open links. Only then is the account made, so only the person with the inbox can set one up under that address. In approval mode it can't sign in until it's approved.
- **The same answer every time:** "Thanks. Check your email to continue." That goes for a new address, one that already has an account (its owner gets an email saying so), and one that's already waiting. Email and details are checked before the address is looked up, so one that fails that check gets the same refusal whatever is on file. Several requests for one address at the same moment get this answer too (if the database keeps turning one away after ten tries, it fails). "Waiting for approval" is only shown at sign-in, after the password matched.
  - Limits. A validator or database rule on your fields that depends on what's already stored can answer differently by address, and so can a check of yours that looks the address up. A hook of yours on `signup-requests` runs only where a request is saved, so if it throws, the answer shows which addresses those are. Put refusals in `checks`. Without transactions, the check can't try a write. On MongoDB it still tests that each value can be cast, but a value refused only when written (a bad ID in a relationship to several collections, or a key with a null character) can still answer differently. On other databases without transactions, only Payload's field checks run first. Inside your own transaction, only MongoDB gets the test write. On other databases the check there is the same as without transactions. The check doesn't change or roll back your transaction. The save is different, as the next point says. The tests use MongoDB only.
  - **Inside your own transaction, treat any error `submitSignup` throws as the whole transaction lost.** If the real save fails there, Payload rolls back the transaction, including your earlier work in it. A later commit can appear to succeed with that work gone.
  - **Nothing on `signup-requests` can be unique.** A request is saved for some addresses only, so a value the database holds just once would let a later request show which. The plugin throws at startup if any field there has `unique`, or any entry in `indexes` does, including ones another plugin adds. It checks again for each sign-up request that gets past the mode, the human check and the site and address limits, which also covers a site started without `onInit`. Don't enforce uniqueness with your own validator or hook either. On MongoDB it also reads the collection's real indexes, at startup and again in that same check. If any index besides `_id` is unique, or is being made unique (`prepareUnique`), the site won't start, and a running one answers each request that reaches the check with a 500, before it looks up or saves anything by address. It does the same if it can't read the list, so the database user needs `listIndexes`, which MongoDB's `read` and `readWrite` roles include. A collection that doesn't exist yet is fine. With `disableDBConnect` and `onInit` on, startup fails after about 10 seconds. The list isn't cached. One read took about 0.2 ms against a local test database, and over a network it adds about one round trip. On other databases, SQL included, **the plugin doesn't read indexes**, so keeping them free of unique ones is up to you. There, while a unique index is in place, a request whose value is already held gets 503 `checkFailed` before the address is looked up, where the check can try a write. That doesn't close the gap.
- **The same time to answer:** a request that reaches the per-email step is answered after a set time (`answerAfterMs`, 2 seconds by default), counted from after your checks. The email is sent in the background and the answer never waits for it. See [Answer time and serverless hosts](#answer-time-and-serverless-hosts).
- **Staff decide in the admin.** Open a request and set Status to Approved or Declined, or select several and use Edit. A waiting request can only be approved or declined; nothing else on it can be changed. Approving activates the account, runs your `onApprove` (roles, memberships), and emails "You're in". Declining deletes the account, which never signed in, and sends a polite email with your optional note. If `onApprove` fails, nothing changes and no email goes out.
- **Your checks** run before anything is stored, for example an age gate. A check can refuse with a message, flag the request for staff ("minor"), or add values to the new account. Answers meant only for checks (`answers`, such as a birth month and year) are never stored. A check that breaks refuses the request. See [Checks](#checks).
- **Checks again at confirm** (`confirmChecks`, optional): run when the person confirms, before the account is made, with the stored details and flag but never the check-only answers. A refusal declines the request; a check that breaks refuses for now and the link still works later.
- **Rate limits** per network address, per email and site-wide. Past the email limit, nothing happens, with the same answer. Use your own limiter, or the built-in one, which stores only hashed keys. A limiter that breaks refuses.
  - The built-in limiter saves each try, then counts, and removes the try if it's over the limit. Tries made at the same moment can't get past the limit. In a burst right at the limit it may refuse more than it needs to, possibly all of them. For the email limit that means the usual answer and no email, so the person has to ask again. It needs its count to see tries already saved, so don't point reads at a replica that can lag behind. A limiter of your own has to hold its limit when tries arrive together, for example with one atomic increment.
  - Which address counts: by default, `x-real-ip` when the request has it (Vercel sets it), otherwise the last `x-forwarded-for` entry, the one added by the proxy in front of the site. That's only right behind one trusted proxy that sets one of these. Behind several proxies, a CDN with its own header, or no proxy at all (where a visitor can send any of these headers), pass `clientAddress` with the header your host vouches for. Requests with no address share one "unknown" count.
  - The site-wide limit (200 an hour) is a cheap way for anyone to block sign-up for an hour. On a public site, use `verifyHuman` (Turnstile or similar) as well.
- **No back door:** once a site has users, an account can't be created by a signed-out API call. Accounts come through sign-up, from staff, or from your own code.
- **Logs:** when something fails, the plugin logs a fixed message with the error's name and a code. Only names and codes on its own list are repeated; an unlisted name shows as `Error` with no code, and an unlisted code is left out. It leaves out the error's message, stack and other details, because those can carry an email address or a name. This covers the plugin's own log lines. What Payload, your mail adapter or your own functions log is up to them.
- **Retention:** requests decided, abandoned or never confirmed are deleted after 90 days (`retentionDays`), with any account that was never confirmed. Waiting requests stay until someone decides them. Run `pruneSignupRequests(payload)` daily.
- **A human check** (Turnstile or similar) through `verifyHuman`. Nothing is wired by default; on a public site, wire one.
- **Who manages it is yours to say, and required.** `access.manage` decides who sees and decides requests and changes the mode, and only an exact `true` counts: see [Access](#access). The plugin won't start without it, so a site can't leave the queue open to every signed-in member. `signupStatus` is shown only to the account itself and to managers. What checks set for the account (a minor flag, say) is kept out of the queue's view.

## On its own, and with others

**On its own:** it needs a users auth collection, Payload's email, and your `access.manage`. Checks, roles on approval and a human check are functions you pass in. It doesn't depend on any other plugin.

**Works with:**
- **Age Gate:** its `ageGateCheck` goes in `checks`. A too-young person is refused, a minor is flagged in the queue, and `minorUntil` is written to the new account. The birth month and year stay in `answers` and are never stored. Its "stay blocked" cookie comes back through `setCookies`, from Age Gate's next release. Age Gate 0.1.x set it on `req.responseHeaders`, which Sign-up doesn't pass on (see [Checks](#checks)), so with 0.1.x the cookie is not set.
- **A tenant plugin** (such as Payload's multi-tenant plugin): pass `scopeField` and `scopeFor`, and add `signup-requests` to its collections, so each site sees its own queue. A link then works only on the site it was asked on.

**Family:** It's part of the **Identity** family (a working draft): plugins designed to sit together for accounts and access. Age Gate is the member it's wired to today.

## Install

```sh
npm install @extantape/payload-plugin-signup
```

```ts
import { signupPlugin } from '@extantape/payload-plugin-signup'

export default buildConfig({
  plugins: [
    signupPlugin({
      // None of these can be `unique`.
      fields: [
        { name: 'firstName', type: 'text', required: true },
        { name: 'lastName', type: 'text', required: true },
      ],
      toUser: (d) => ({ name: `${d.firstName} ${d.lastName}` }),
      checks: [myAgeGate], // ({ data, answers, email, req, payload }) => { refuse?, flag?, userData?, setCookies? }
      onApprove: async ({ user, req, payload }) => {
        /* give roles */
      },
      access: { manage: ({ req }) => req.user?.role === 'admin' }, // required
      emails: { verify: myBrandedVerifyEmail }, // any of verify, pending, approved, declined, alreadyHasAccount
      urls: { signIn: 'https://example.com/login', resetPassword: 'https://example.com/forgot-password' },
    }),
  ],
})
```

Build the collections' indexes before first use (`signup-requests`, `signup-attempts`, and the new `signupStatus` on your users). If you build your own confirm page, show what was asked for with `readSignupRequest`, ask for the password there and post `{ token, password }`; never confirm when the page loads. With a tenant plugin, pass `scopeField` and `scopeFor`, and add `signup-requests` to your tenant plugin's collections, so each site sees its own queue. The mode setting is one for the whole install.

## Answer time and serverless hosts

`submitSignup`, and so `POST /api/signup/request`, answers a request that gets past the mode, the human check, the address and site limits, your checks and the check of its email and details no sooner than `answerAfterMs` after those steps. It's a whole number of milliseconds from 500 to 10000, and 2000 by default. A request that couldn't be saved fails after the same time. Refusals made earlier (a closed form, a check's refusal, an email or details that can't be accepted, or that check itself failing) are answered straight away.

The request is saved before it's answered. If saving takes longer than `answerAfterMs`, the answer waits for it, and the time can then differ from one case to another. Set a time comfortably longer than your database needs. What your checks and other steps before this point take is added on top.

The email is sent in the background, so an answer can arrive before the email has gone, and a failure to send shows only in your logs.

- **A server that stays running** (`next start`, a container) needs nothing more.
- **A serverless host** (Vercel, AWS Lambda and the like) can stop a function once it has answered, and an email still sending would be lost. Give `waitUntil`, the host's way to keep working after the answer:

```ts
import { waitUntil } from '@vercel/functions'
signupPlugin({ waitUntil, access })

// or, with Next.js
import { after } from 'next/server'
signupPlugin({ waitUntil: (work) => after(work), access })
```

It's called once for each request that reaches this step, whatever the outcome, with a promise that never rejects. Next's `after` only works while a request is being handled, so if your own scripts call `submitSignup` outside one, use a function that allows for that. If `waitUntil` throws, the request is still answered and the log says so. A host with no way to keep working after the answer can't promise the email is sent. Without `waitUntil`, the log warns whenever an email is still sending at the answer.

## Upgrading from 0.2.0

The plugin's stored data and collections don't change. If one of your sign-up fields is unique, step 9 changes your own. 0.3.0 doesn't arrive through a `^0.2.0` range, so change the version yourself.

1. On a serverless host, set `waitUntil` (above).
2. Expect each sign-up request to take at least 2 seconds. Show a busy state on your form, and check that any timeout around it is longer. Tests that call `submitSignup` can set `answerAfterMs: 500`.
3. Don't expect the email to have been sent when `submitSignup` returns.
4. If you pass `rateLimit`, check that it holds its limit when tries arrive at once.
5. If you search or alert on the logs, `err` now holds only `name` and, when there is one, `code`. Both come from a fixed list: your own error classes show as `Error`. To see why an email failed, use your mail provider's logs.
6. Handle the `details` error code. `POST /api/signup/request` answers 400 with it when details can't be accepted. `submitSignup` throws a `SignupError` with it in place of Payload's `ValidationError`; when a field check failed, the list is still at `error.data.errors`. An email Payload won't accept gets the `email` code.
7. Send complete, valid details with every request, repeats included. Each request is checked as a new one.
8. Field hooks and validators on `email` and your `fields` now run once more for each request, in the check before saving, so keep them free of side effects. With transactions, the check also writes the request under a made-up address and rolls it back. No collection hooks run for it. Inside your own transaction, that write happens only on MongoDB.
9. **Make nothing on `signup-requests` unique, or the site won't start.** Remove `unique` from your `fields`, and from any field or index that your config or another plugin adds to that collection. Then drop the index from the database, because removing the setting may leave it there. On MongoDB, list them in `mongosh` with `db.getCollection('signup-requests').getIndexes()`, and drop each one marked `unique` or `prepareUnique`, except `_id_`, with `db.getCollection('signup-requests').dropIndex('<name>')`. The site won't start until they're gone. On an SQL database, use a migration. The plugin doesn't check there. If a value has to be unique on accounts, handle that where you make or edit the account.

## Checks

A check is a function in `checks`, run in order when a request comes in:

```ts
type Check = (args: { data; answers; email; req: PayloadRequest; payload }) =>
  { refuse?: string; flag?: string; userData?: Record<string, unknown>; setCookies?: string[] } | void
```

- `req` is the request itself, headers and cookies included. A check written to take less (`Partial<PayloadRequest>`) still fits. Calling `submitSignup` from your own code with a partial request, or none, is fine: Payload's `createLocalReq` completes it, with empty headers.
- `setCookies` are whole `Set-Cookie` values. `POST /api/signup/request` sets them on its response, whether the request is taken or refused. `submitSignup` hands them back as `setCookies` on its result, or on the `SignupError` it throws, so your own form can set them. Each must be printable ASCII (space to `~`), as cookie syntax allows; anything else counts as a broken check and refuses (503 `checkFailed`) before anything is stored or emailed.
- Confirm checks (`confirmChecks`) work the same way: they get the request itself, and their `setCookies` go on the `POST /api/signup/verify` response, as JSON or the page, confirmed or refused. `verifySignup` hands them back on its result or its `SignupError`.
- Nothing else about the response is a check's to change. Each check runs with an empty `req.responseHeaders` of its own, and Sign-up throws that list away afterwards, so headers a check adds there never reach the response. The request's own list (an auth strategy's, say) is put back untouched. Sign-up and its checks don't import each other: the check returns plain values.

## Endpoints

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/signup/mode` | | `{ mode, accepting, message }` |
| `POST /api/signup/request` | `{ email, details, answers?, humanToken? }` | 202 `{ ok, message }`, or an error `{ error: { code, message } }`, either with any cookies the checks set |
| `GET /api/signup/verify?token=` | | A small page: what was asked for (email and details), then choose a password and confirm |
| `GET /api/signup/details?token=` | | `{ email, details: [{ name, label, value }] }` for your own confirm page: only the email and the `confirmShows` fields, no ids, and it never uses up the link. A used, expired or made-up token all get the same 400 `badLink`. Counts against the `verify` rate limit |
| `POST /api/signup/verify` | `{ token, password }` as JSON, or the page's form (`token`, `password`, `confirm`) | JSON `{ status: 'pending' or 'active' }`, or a page |

Error codes: `closed`, `inviteOnly`, `email`, `details` (details that can't be accepted; the message names the fields when it can), `password`, `passwordMismatch` (the page only), `refused`, `checkFailed`, `human`, `busy`, `badLink`, `hasAccount` (an account was made for the address since they asked). The same functions are exported for your own pages: `submitSignup`, `verifySignup`, `currentMode`, and `readSignupRequest` to show what was asked for on your confirm page (it only reads; the link still works). The confirm page shows only the email and the fields you list in `confirmShows` (default none), because a mistyped address sends the link to a stranger. Hidden fields and fields with their own read access never show.

## Access

`access.manage` decides who manages sign-up, and only an answer of exactly `true`, for a signed-in
user, counts. Anything else is a no: `false`, `1`, `'yes'`, an object, a query (`Where`), or an error
thrown or rejected. An error doesn't escape as a 500: REST answers 403, as for anyone else who isn't a
manager. It's typed as Payload's `Access` so existing rules fit, but what it returns is never passed to
Payload, so an object that looks like a query can't widen the queue to every request.

| Where | A manager | Anyone else, or signed out |
|---|---|---|
| Sign-up requests (applicants' emails and details) | Reads, decides, deletes | Nothing |
| Sign-up settings (the mode and messages) | Reads and changes | Nothing |
| An account's `signupStatus` | Reads | Only the account itself reads its own |

Nobody creates requests or changes `signupStatus` directly: the plugin does. Each site seeing only its
own queue comes from a tenant plugin with `scopeField` (above), not from a query in `access.manage`.

## Commands

```sh
npm test          # integration tests, in-memory MongoDB
npm run typecheck
npm run build
```

## License

MIT. See [LICENSE](LICENSE).
