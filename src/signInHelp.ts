import { createHmac } from 'node:crypto'

import type { CollectionSlug, Payload } from 'payload'

import { allowed, answerOnTime, tellStaff } from './flow.js'
import type { ID, Req, ResolvedSignup, StepUp } from './types.js'
import { adminURL, localeOf, normalizeEmail, requestFor, safeError, signupOf, SignupError, validEmail } from './util.js'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const sys = { overrideAccess: true, depth: 0 } as const
const DAY = 24 * 60 * 60 * 1000

/** Days a failed sign-in's record is kept and counted. Help is offered for trouble inside this time. */
export const SIGN_IN_FAILURE_DAYS = 7

/** What a help request answers, whether or not anything was stored, so the form never tells which. */
export const HELP_RECEIVED = 'Thanks. If we can help, we\'ll be in touch by email.'

const helpOf = (payload: Payload): ResolvedSignup & { signInHelp: NonNullable<ResolvedSignup['signInHelp']> } => {
  const o = signupOf(payload)
  if (!o.signInHelp) throw new Error('Sign-up: sign-in help is off. Set `signInHelp` to use it.')
  return o as ResolvedSignup & { signInHelp: NonNullable<ResolvedSignup['signInHelp']> }
}

/** A typed address as it's compared: trimmed, lowercased, and cut to 320 characters. Empty when nothing usable was typed. */
const typed = (email: unknown) => normalizeEmail(email).slice(0, 320)

/** The stored key for a typed address: an HMAC keyed with the Payload secret. The address itself is never stored. */
const keyOf = (payload: Payload, email: string) => createHmac('sha256', payload.secret).update(`signup-sign-in:${email}`).digest('hex')

const iso = (time: number) => new Date(time).toISOString()

const count = async (payload: Payload, slug: string, keyHash: string, kind: 'failure' | 'run' | 'dropped', after: number) =>
  (await payload.count({ collection: slug as CollectionSlug, where: { and: [{ keyHash: { equals: keyHash } }, { kind: { equals: kind } }, { at: { greater_than: iso(after) } }] }, overrideAccess: true })).totalDocs

const runs = (payload: Payload, o: ResolvedSignup, keyHash: string, now: number) => count(payload, o.failures, keyHash, 'run', now - SIGN_IN_FAILURE_DAYS * DAY)

/**
 * Record one failed sign-in against the address that was typed, whether or not an account has it, so the record can't
 * say which addresses have accounts. Only a keyed hash of the address, the kind and the time are stored. The plugin
 * calls this for failed sign-ins through Payload's REST login. A site whose own form signs in through the Local API
 * calls it after a wrong email or password. It throws if the record can't be written, so catch it where the sign-in's
 * answer mustn't change. `help` says whether this address would now be offered help.
 *
 * Each time an address collects `stepUpAfter` more failures, a run is recorded. Failures at the same millisecond as a
 * run count toward that run only.
 */
export async function recordSignInFailure(payload: Payload, email: unknown, now = new Date()): Promise<{ help: boolean }> {
  const o = helpOf(payload)
  const address = typed(email)
  if (!address) return { help: false }
  const keyHash = keyOf(payload, address)
  const time = now.getTime()
  const at = iso(time)
  const collection = o.failures as CollectionSlug
  await payload.create({ collection, data: { kind: 'failure', keyHash, at } as never, ...sys })
  const kept = time - SIGN_IN_FAILURE_DAYS * DAY
  const lastRun = (
    (await payload.find({ collection, where: { and: [{ keyHash: { equals: keyHash } }, { kind: { equals: 'run' } }, { at: { greater_than: iso(kept) } }] }, sort: '-at', limit: 1, pagination: false, ...sys })).docs as Doc[]
  )[0]
  const since = lastRun ? Math.max(kept, new Date(lastRun.at as string).getTime()) : kept
  if ((await count(payload, o.failures, keyHash, 'failure', since)) >= o.signInHelp.stepUpAfter) await payload.create({ collection, data: { kind: 'run', keyHash, at } as never, ...sys })
  return { help: (await runs(payload, o, keyHash, time)) >= o.signInHelp.helpAfterRuns }
}

/**
 * Whether a sign-in try for this typed address should pass the site's extra check first (a bot check, say): `yes`
 * after `stepUpAfter` failures inside the window, from any network. It only reads. `unknown` means the record
 * couldn't be read, or sign-in help is off: treat it as `yes`. Accounts never lock here. The check itself is the site's.
 */
export async function needsStepUp(payload: Payload, email: unknown, now = new Date()): Promise<StepUp> {
  try {
    const o = helpOf(payload)
    const address = typed(email)
    if (!address) return 'no'
    const failures = await count(payload, o.failures, keyOf(payload, address), 'failure', now.getTime() - o.signInHelp.stepUpWindowMinutes * 60_000)
    return failures >= o.signInHelp.stepUpAfter ? 'yes' : 'no'
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: sign-in failures not readable, so the step-up answer is unknown' })
    return 'unknown'
  }
}

/**
 * Whether to offer help to someone signing in with this typed address: true after `helpAfterRuns` runs of failures in
 * 7 days. Worked out from what was typed alone, so it's the same for an address with an account and one without. It
 * only reads. If the record can't be read, the answer is false, and the log says so.
 */
export async function needsSignInHelp(payload: Payload, email: unknown, now = new Date()): Promise<boolean> {
  try {
    const o = helpOf(payload)
    const address = typed(email)
    return address ? (await runs(payload, o, keyOf(payload, address), now.getTime())) >= o.signInHelp.helpAfterRuns : false
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: sign-in failures not readable, so no help is offered' })
    return false
  }
}

/**
 * How many failed sign-ins were recorded for this typed address since `sinceMs` (a time in milliseconds), for a site
 * that wants to say more than "check your password" to someone who has failed often. Counted from what was typed
 * alone, so an address with an account and one without answer alike. It only reads, takes no rate limit, and is for
 * the site's own server code: the plugin's endpoints never call it, so no visitor can ask it about an address.
 * `sinceMs` is clamped to the 7 days the records are kept. It throws a plain `Error` when sign-in help is off or
 * `sinceMs` isn't a time that has passed. It answers `null` if the record can't be read, and the log says so.
 */
export async function recentFailureCount(payload: Payload, email: unknown, sinceMs: number, now = new Date()): Promise<number | null> {
  const o = helpOf(payload)
  const time = now.getTime()
  if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs > time) throw new Error('Sign-up: `recentFailureCount` needs `sinceMs`, a time in milliseconds that has already passed.')
  const address = typed(email)
  if (!address) return 0
  try {
    return await count(payload, o.failures, keyOf(payload, address), 'failure', Math.max(sinceMs, time - SIGN_IN_FAILURE_DAYS * DAY))
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: sign-in failures not readable, so the failure count is unknown' })
    return null
  }
}

/** The one key every dropped-help record carries. It names nobody: only that a request was dropped, and when. */
const DROPPED_KEY = 'help'

/** Note that a help request was dropped (cap reached, limiter broken, or save failed). Never throws, never stores the address. */
async function noteDropped(payload: Payload, o: ResolvedSignup): Promise<void> {
  try {
    await payload.create({ collection: o.failures as CollectionSlug, data: { kind: 'dropped', keyHash: DROPPED_KEY, at: iso(Date.now()) } as never, ...sys })
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: a dropped help request could not be counted' })
  }
}

/**
 * How many help requests the plugin dropped since `sinceMs` (a time in milliseconds), for managers to see: the
 * site-wide cap was reached or couldn't be checked, or the save failed. The request that would have been stored
 * wasn't, and the caller was thanked as usual. Only a count and a time are kept, for 7 days, with no address and no
 * message. `sinceMs` is clamped to those 7 days. It throws a plain `Error` when sign-in help is off or `sinceMs` isn't
 * a time that has passed, and answers `null` if the count can't be read.
 */
export async function droppedHelpCount(payload: Payload, sinceMs: number, now = new Date()): Promise<number | null> {
  const o = helpOf(payload)
  const time = now.getTime()
  if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs > time) throw new Error('Sign-up: `droppedHelpCount` needs `sinceMs`, a time in milliseconds that has already passed.')
  try {
    return await count(payload, o.failures, DROPPED_KEY, 'dropped', Math.max(sinceMs, time - SIGN_IN_FAILURE_DAYS * DAY))
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: dropped help requests not readable, so the count is unknown' })
    return null
  }
}

export type HelpInput ={ email?: unknown; message?: unknown }
export type HelpResult = { ok: true; message: string }

/**
 * Take a help request from the sign-in page: the address typed and an optional message, for managers to handle. It is
 * stored only when that address would be offered help. For any other address the answer is the same and nothing is
 * stored, so the form can't be used to fill the managers' list. No account is ever looked up, so an address with an
 * account and one without are treated alike.
 *
 * Limited per network address (`help`, only with a `clientAddress`) and per typed address (`helpEmail`); past either,
 * or if either limiter breaks, the request is refused with `busy`. Those two count every request. The site-wide cap
 * (`helpSite`) bounds how many requests are stored in an hour. It is asked only about a request that would be stored,
 * and its answer is never shown: past the cap, or if it breaks or answers anything but `true`, nothing is stored, the
 * log says so, and the caller gets the usual answer. A request that would be stored but can't be saved is logged and
 * answered the same way. Answered after `answerAfterMs`, whatever happened, and the staff notice goes after the answer
 * (give `waitUntil` on a serverless host). With `scopeField`, the request keeps the site from `scopeFor`, and a request
 * with no site is refused. Refusals throw a `SignupError`: `email`, `busy` (429) or `unavailable` (503), and none of
 * them depends on whether the address would be offered help.
 */
export async function requestSignInHelp(payload: Payload, input: HelpInput, req: Req = {}, now = new Date()): Promise<HelpResult> {
  const o = helpOf(payload)
  const r = await requestFor(payload, req)
  const email = normalizeEmail(input?.email)
  if (!validEmail(email)) throw new SignupError('email', 'Please enter a valid email address.')
  const message = typeof input?.message === 'string' ? input.message.trim().slice(0, 1000) : ''
  // Per network address (only when the host says how to read one), then per typed address. Both count every request,
  // whatever address was typed. The site-wide cap comes later and is never shown to the caller.
  const address = o.clientAddress(r)
  if ((address !== null && !(await allowed(payload, 'help', address, r))) || !(await allowed(payload, 'helpEmail', email, r)))
    throw new SignupError('busy', 'Too many requests for help right now. Please try again in an hour.', 429)
  const unavailable = () => new SignupError('unavailable', 'We couldn\'t take your request just now. Please try again later.', 503)

  let site: ID | null = null
  if (o.scopeField) {
    try {
      site = (await o.scopeFor?.(r)) ?? null
    } catch {
      site = null
    }
    if (site === null) throw unavailable()
  }
  // From here on, what happens depends on the address, so nothing the caller sees may: the answer is the same, it
  // comes after `answerAfterMs`, stored or not, and the staff notice is never awaited. The one refusal left here,
  // a failure record that can't be read, happens before the address is known to be offered, for every address alike.
  const answerAt = performance.now() + o.answerAfterMs
  const stored = (async (): Promise<Doc | null> => {
    let offered: boolean
    try {
      offered = (await runs(payload, o, keyOf(payload, typed(email)), now.getTime())) >= o.signInHelp.helpAfterRuns
    } catch (error) {
      // Fail closed: an answer of "thanks" here would promise help that nobody was asked for.
      payload.logger.error({ err: safeError(error), msg: 'signup: sign-in failures not readable, so a help request was refused' })
      throw unavailable()
    }
    if (!offered) return null
    // The site-wide cap counts only requests that would be stored, so its answer must never reach the caller. Past
    // it, or with a limiter that breaks or answers anything but `true`, nothing is stored and the answer is the usual one.
    if (!(await allowed(payload, 'helpSite', 'all', r))) {
      payload.logger.warn({ msg: 'signup: the site-wide sign-in help cap (helpSite) is reached or could not be checked, so a help request was not stored' })
      await noteDropped(payload, o)
      return null
    }
    try {
      return (await payload.create({
        collection: o.help as CollectionSlug,
        data: { email, ...(message ? { message } : {}), ...(o.scopeField ? { site: String(site) } : {}) } as never,
        ...sys,
        context: { signupInternal: true },
      })) as Doc
    } catch (error) {
      payload.logger.error({ err: safeError(error), msg: 'signup: a help request could not be saved, so it was not stored' })
      await noteDropped(payload, o)
      return null
    }
  })()
  const told = stored.then(
    (help) => (help ? tellStaff(payload, { about: 'signInHelp', help, url: adminURL(payload, o.help, help.id as ID), locale: localeOf(payload, r), scope: site }, r) : undefined),
    () => undefined,
  )
  await answerOnTime(payload, answerAt, stored, told)
  return { ok: true, message: HELP_RECEIVED }
}

/** Delete failure records past their 7 days and help requests past their retention. Called by `pruneSignupRequests`. */
export async function pruneSignInHelp(payload: Payload, now: Date): Promise<{ signInFailures: number; helpRequests: number }> {
  const o = signupOf(payload)
  if (!o.signInHelp) return { signInFailures: 0, helpRequests: 0 }
  const older = (days: number) => ({ less_than: iso(now.getTime() - days * DAY) })
  const failures = await payload.delete({ collection: o.failures as CollectionSlug, where: { at: older(SIGN_IN_FAILURE_DAYS) }, ...sys })
  const help = await payload.delete({ collection: o.help as CollectionSlug, where: { createdAt: older(o.signInHelp.retentionDays) }, ...sys })
  return { signInFailures: failures.docs.length, helpRequests: help.docs.length }
}
