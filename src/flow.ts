import { randomUUID } from 'node:crypto'

import { beforeChangeTraverseFields, beforeValidateTraverseFields, deepCopyObjectSimple, ValidationError, type CollectionSlug, type Payload, type PayloadRequest, type Where } from 'payload'

import { pruneSignInHelp } from './signInHelp.js'
import type { ID, LimitKind, Req, SignupMode, StaffNotice, StaffReason } from './types.js'
import { MODES } from './types.js'
import { adminURL, asReq, cookiesOf, withOwnResponseHeaders, hashKey, hashToken, idOf, localeOf, localPath, newToken, normalizeEmail, isWriteConflict, refuseUnique, requestFor, retryWriteConflict, safeError, signupOf, SignupError, transaction, validEmail, waitUntilTime } from './util.js'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const sys = { overrideAccess: true, depth: 0 } as const
const internal = { signupInternal: true }
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/** What the form says for every request it takes, whatever happened, so it never tells who has an account. */
export const RECEIVED = 'Thanks. Check your email to continue.'

// ---------------------------------------------------------------------------------------------
// Mode

/**
 * The mode now. The site's lock (`forceMode`, or `SIGNUP_MODE`) wins, then the admin setting. Anything that
 * can't be read or isn't a known mode is `closed`: sign-up fails shut.
 */
export async function currentMode(payload: Payload): Promise<{ mode: SignupMode; message: string | null }> {
  const o = signupOf(payload)
  try {
    const settings = (await payload.findGlobal({ slug: o.settings as never, ...sys })) as Doc
    const mode = (o.forceMode ?? settings?.mode) as SignupMode
    if (!MODES.includes(mode)) return { mode: 'closed', message: null }
    const message =
      mode === 'invite-only' ? settings?.inviteOnlyMessage || 'Sign-up is by invitation for now.' : mode === 'closed' ? settings?.closedMessage || 'Sign-up is closed for now.' : null
    return { mode, message }
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: settings not readable, so sign-up is closed' })
    return { mode: 'closed', message: 'Sign-up is closed for now.' }
  }
}

// ---------------------------------------------------------------------------------------------
// Rate limits

/** True to allow. The site's limiter if it gave one, else the built-in one. Any error refuses. */
export async function allowed(payload: Payload, kind: LimitKind, key: string, req: Req): Promise<boolean> {
  const o = signupOf(payload)
  try {
    if (o.rateLimit) return (await o.rateLimit(kind, key, req)) === true
    return await countTry(payload, kind, hashKey(payload.secret, kind, key), o.limits[kind])
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: `signup: rate limit (${kind}) not checked, so refused` })
    return false
  }
}

/**
 * The built-in limiter. It saves the try first and counts afterwards, so tries made at the same moment see each other
 * and no more than `limit` are allowed in an hour. A refused try is removed, so it doesn't count later. In a burst
 * right at the limit, tries can see each other before they're removed, so more may be refused than needed.
 */
async function countTry(payload: Payload, kind: LimitKind, keyHash: string, limit: number): Promise<boolean> {
  const collection = signupOf(payload).attempts as CollectionSlug
  const mine = (await payload.create({ collection, data: { kind, keyHash, at: new Date().toISOString() } as never, ...sys })) as Doc
  let admitted = false
  try {
    const since = new Date(Date.now() - HOUR).toISOString()
    const { totalDocs } = await payload.count({ collection, where: { and: [{ kind: { equals: kind } }, { keyHash: { equals: keyHash } }, { at: { greater_than: since } }] }, overrideAccess: true })
    admitted = totalDocs <= limit
    return admitted
  } finally {
    // A try that can't be removed stays counted for the hour, which only refuses more.
    if (!admitted)
      await payload.delete({ collection, id: mine.id as ID, ...sys }).catch((error: unknown) => payload.logger.error({ err: safeError(error), msg: `signup: a refused try (${kind}) was not removed` }))
  }
}

// ---------------------------------------------------------------------------------------------
// Emails, after the work is saved: a failed email never undoes it, and is logged.

async function send(payload: Payload, to: string, build: () => Promise<{ subject: string; html: string; text: string }> | { subject: string; html: string; text: string }) {
  try {
    const mail = await build()
    await payload.sendEmail({ to, subject: mail.subject, html: mail.html, text: mail.text })
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: an email was not sent' })
  }
}

/**
 * Tell staff that something is left for them, the way the site chose with `notifyStaff`: its own function, or the
 * `staffNotice` email to its list. Without `notifyStaff`, nothing. A notice that fails, or is past the site-wide
 * `staffNotice` limit, is logged and changes nothing. It never throws.
 */
export async function tellStaff(payload: Payload, notice: StaffNotice, req: PayloadRequest): Promise<void> {
  const o = signupOf(payload)
  if (!o.notifyStaff) return
  try {
    // A site-wide cap, so a burst of requests can't flood the staff inbox. What's past it is still in the admin.
    if (!(await allowed(payload, 'staffNotice', 'all', req))) {
      payload.logger.warn({ msg: 'signup: the hourly limit on staff notices was reached, so this one was not sent. The admin list still has it.' })
      return
    }
    if (typeof o.notifyStaff === 'function') return void (await o.notifyStaff({ ...notice, req, payload }))
    const mail = await o.emails.staffNotice({ ...notice, req, payload })
    for (const to of o.notifyStaff) await payload.sendEmail({ to, subject: mail.subject, html: mail.html, text: mail.text })
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: staff were not told about something left for them' })
  }
}

const origin = (payload: Payload) => (payload.config.serverURL || '').replace(/\/$/, '')
const urls = (payload: Payload) => {
  const o = signupOf(payload)
  return {
    verify: (token: string) => o.urls?.verify?.(token) ?? `${origin(payload)}/api/signup/verify?token=${encodeURIComponent(token)}`,
    signIn: o.urls?.signIn ?? `${origin(payload)}/admin/login`,
    reset: o.urls?.resetPassword ?? `${origin(payload)}/admin/forgot`,
  }
}

// ---------------------------------------------------------------------------------------------
// Checking a request before the address is looked up

const badDetails = (errors?: { path: string; label?: unknown }[]) => {
  const labels = [...new Set((errors ?? []).map((e) => (typeof e.label === 'string' ? e.label.replace(/^Details > /, '') : '')).filter(Boolean))]
  return new SignupError('details', labels.length ? `Please check these details and try again: ${labels.join(', ')}.` : 'Please check the details you entered, then try again.', 400, errors)
}

/** Errors that mean the database can't hold a value: Mongoose's casting and validation, and BSON's encoding. */
const UNSTORABLE = ['ValidationError', 'CastError', 'BSONError']

/** The Mongoose model behind a collection, on MongoDB only. */
const mongooseModel = (payload: Payload, slug: string) => {
  const Model = (payload.db as unknown as { collections?: Record<string, (new (data: Doc) => { validate: () => Promise<unknown> }) | undefined> }).collections?.[slug]
  return typeof Model?.prototype?.validate === 'function' ? { validate: (data: Doc) => new Model(data).validate() } : undefined
}

/**
 * Check a request the way saving it would, without saving it, so what can't be stored is refused the same way whatever
 * the address's state. First Payload's own steps for the `email` and `details` fields (hooks and validators included),
 * on a copy. Then, where the database has transactions, the result is written under a made-up address in a transaction
 * that is always rolled back: that finds what only the database layer refuses. No collection hooks run.
 *
 * Inside a caller's own transaction, only MongoDB gets that write. An SQL database can make a second transaction wait
 * for the caller's, or turn it away, and the check never writes in the caller's.
 */
async function checkRequest(payload: Payload, req: PayloadRequest, request: { email: string; details: Record<string, unknown> } & Record<string, unknown>): Promise<void> {
  const o = signupOf(payload)
  const collection = payload.collections[o.requests as CollectionSlug]!.config
  const fields = collection.fields.filter((field) => 'name' in field && (field.name === 'email' || field.name === 'details'))
  const data = deepCopyObjectSimple(request) as Doc
  const errors: { path: string; label?: unknown; message: string }[] = []
  const mergeLocaleActions: (() => Promise<void> | void)[] = []
  const args = {
    collection,
    context: { ...req.context },
    data,
    doc: {},
    fields,
    global: null,
    operation: 'create' as const,
    overrideAccess: true,
    parentIndexPath: '',
    parentIsLocalized: false,
    parentPath: '',
    parentSchemaPath: '',
    req,
    siblingData: data,
    siblingDoc: {},
  }
  await withOwnResponseHeaders(req, async () => {
    await beforeValidateTraverseFields({ ...args, docForHooks: {} } as never)
    await beforeChangeTraverseFields({ ...args, docWithLocales: {}, errors, fieldLabelPath: '', mergeLocaleActions, siblingDocWithLocales: {} } as never)
  })
  if (errors.some((e) => e.path === 'email')) throw new SignupError('email', 'Please enter a valid email address.')
  if (errors.length) throw badDetails(errors)
  for (const merge of mergeLocaleActions) await merge()

  const standIn = { ...data, email: `check-${randomUUID()}@example.com` }
  const apart = !req.transactionID || payload.db.name === 'mongoose'
  const id = (apart ? await payload.db.beginTransaction?.() : undefined) ?? undefined
  try {
    if (id) await payload.db.create({ collection: o.requests as CollectionSlug, data: standIn, req: { transactionID: id } as never })
    // Without transactions nothing is written. On MongoDB, the model checks that each value can be cast.
    else await mongooseModel(payload, o.requests)?.validate(standIn)
  } catch (error) {
    // A collision with another write got as far as the database, so the values can be held. What happens next is the
    // real save's to decide.
    if (isWriteConflict(error)) return
    // `refuseUnique` found nothing, so this is an index it doesn't read (not MongoDB), or one added since. Refused here,
    // before the address is looked up, so the real save isn't left to meet it for some addresses only.
    if (error instanceof ValidationError) {
      payload.logger.error({ err: safeError(error), msg: 'signup: the database keeps something on sign-up requests unique, which sign-up does not allow. Drop that index.' })
      throw new SignupError('checkFailed', 'We couldn\'t take your request just now. Please try again later.', 503)
    }
    if (UNSTORABLE.includes(safeError(error).name)) throw badDetails()
    throw error
  } finally {
    if (id) await payload.db.rollbackTransaction(id).catch((error: unknown) => payload.logger.error({ err: safeError(error), msg: 'signup: the check of a request was not rolled back' }))
  }
}

// ---------------------------------------------------------------------------------------------
// What an address gets

/**
 * Whether the site holds an address. Only exactly `false` lets it through: `true`, any other answer, a throw or a
 * rejection holds it. The log says what kind of failure it was and never names the address.
 */
async function isHeld(payload: Payload, email: string, scope: ID | null, req: PayloadRequest): Promise<boolean> {
  const o = signupOf(payload)
  if (!o.holdAddress) return false
  try {
    const answer = await o.holdAddress(email, { scope, req, payload })
    if (answer === false) return false
    if (answer !== true) payload.logger.error({ msg: 'signup: holdAddress didn\'t answer true or false, so the address was held' })
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: holdAddress didn\'t answer true or false, so the address was held' })
  }
  return true
}

/** What happens for an address: nothing (held, or a decline stands), the existing-account email, or a link. */
type Outcome =
  | { outcome: 'nothing'; reason: 'held' | 'declined' }
  | { outcome: 'hasAccount'; account: 'active' | 'pending' }
  | { outcome: 'verify'; open: Doc | undefined }

/**
 * The one place that decides what an address gets, for `submitSignup` and `resendSignup` alike, so they can't drift
 * apart. The same three lookups run in every case, so the timing says little about the address. It writes nothing.
 */
async function addressOutcome(payload: Payload, rq: PayloadRequest, email: string, { held }: { held: boolean }): Promise<Outcome> {
  const o = signupOf(payload)
  const existing = ((await payload.find({ collection: o.users as CollectionSlug, where: { email: { equals: email } }, limit: 1, pagination: false, ...sys, req: rq })).docs as Doc[])[0]
  const declined = await payload.count({ collection: o.requests as CollectionSlug, where: { and: [{ email: { equals: email } }, { status: { equals: 'declined' } }] }, overrideAccess: true, req: rq })
  const open = ((await payload.find({ collection: o.requests as CollectionSlug, where: { and: [{ email: { equals: email } }, { status: { equals: 'unverified' } }] }, limit: 1, pagination: false, ...sys, req: rq })).docs as Doc[])[0]
  if (held) return { outcome: 'nothing', reason: 'held' }
  // An account whose status is missing counts as active, as it does at sign-in.
  if (existing) return { outcome: 'hasAccount', account: (existing.signupStatus ?? 'active') === 'active' ? 'active' : 'pending' }
  // A decline stands for its retention time: asking again in that time changes nothing.
  if (declined.totalDocs) return { outcome: 'nothing', reason: 'declined' }
  return { outcome: 'verify', open }
}

/** The email an outcome sends, in the background after the work is saved. */
async function sendOutcome(
  payload: Payload,
  r: PayloadRequest,
  result: Outcome,
  to: { email: string; name?: string; locale: string | null; scope: ID | null; token: string },
): Promise<void> {
  const o = signupOf(payload)
  const u = urls(payload)
  const { token, ...who } = to
  if (result.outcome === 'verify') await send(payload, to.email, () => o.emails.verify({ ...who, url: u.verify(token), hours: o.linkHours, req: r, payload }))
  if (result.outcome === 'hasAccount')
    await send(payload, to.email, () => o.emails.alreadyHasAccount({ ...who, signInURL: u.signIn, resetURL: u.reset, account: { status: result.account }, req: r, payload }))
}

// ---------------------------------------------------------------------------------------------
// Submit

/** What a taken request answers. `setCookies` is there only when a check asked for cookies. */
export type SubmitResult = { ok: true; message: string; setCookies?: string[] }

export type SignupInput = {
  email?: unknown
  /** The request's details, checked against the site's `fields` and kept with the request. */
  details?: unknown
  /** Answers only the site's checks see, never stored (for example a birth month and year for an age gate). */
  answers?: unknown
  humanToken?: string
}

/**
 * Take a sign-up request. No account and no password yet: the account is made when the address's owner confirms
 * and chooses a password (`verifySignup`), so nobody can set up an account under someone else's address.
 *
 * Refusals the person can act on (mode, a bad email, details that can't be accepted, a site check, too many tries)
 * throw a `SignupError`. Email and details are checked before the address is looked up.
 * Everything else ends in the same `{ ok: true }` and an email, whether the address is new, already has an
 * account, or is already waiting: the form never tells. Each case does the same lookups, and answers after the same
 * time, `answerAfterMs`, without waiting for the email. An email still sending then carries on; a serverless host
 * must give `waitUntil` so it isn't cut off.
 *
 * Cookies the checks ask for come back as `setCookies`, on the result or on the refusal (`SignupError`), for the
 * response. Sign-up's own endpoint sets them; a site's own form should too.
 */
export async function submitSignup(payload: Payload, input: SignupInput, req: Req = {}): Promise<SubmitResult> {
  const o = signupOf(payload)
  const r = await requestFor(payload, req)
  const { mode, message } = await currentMode(payload)
  if (mode === 'closed' || mode === 'invite-only') throw new SignupError(mode === 'closed' ? 'closed' : 'inviteOnly', message ?? 'Sign-up is closed for now.', 403)

  const address = o.clientAddress(r)
  if (o.verifyHuman) {
    let human = false
    try {
      human = (await o.verifyHuman({ token: input.humanToken, address, req: r })) === true
    } catch (error) {
      payload.logger.error({ err: safeError(error), msg: 'signup: the human check failed, so refused' })
    }
    if (!human) throw new SignupError('human', 'Please confirm you\'re a person, then try again.')
  }
  // Without a known address the per-address limit is skipped and the site-wide one stands, so no visitor can use up
  // a count that everyone else shares.
  if (!(await allowed(payload, 'site', 'all', r)) || (address !== null && !(await allowed(payload, 'address', address, r))))
    throw new SignupError('busy', 'Too many sign-up requests right now. Please try again in an hour.', 429)
  // Again here, because a site can start without running `onInit`, and an index can be added to the database while it
  // runs. It comes after the human check and the limits, so a request they turn away never reads the indexes, and
  // before the email is read, so nothing is looked up or saved by address first.
  try {
    await refuseUnique(payload)
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: every sign-up request is refused, because something on sign-up requests is unique, or its indexes can\'t be read. Check the config and the database\'s indexes.' })
    throw error
  }

  const email = normalizeEmail(input.email)
  if (!validEmail(email)) throw new SignupError('email', 'Please enter a valid email address.')
  const asObject = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
  const details = asObject(input.details)
  const answers = asObject(input.answers)

  // Site checks (an age gate, for example). A refusal is shown; a check that breaks refuses (fail closed).
  // Cookies a check asks for (a "stay blocked" cookie, say) go out with the answer, refusals included.
  const flags: string[] = []
  const setCookies: string[] = []
  const withCookies = (error: SignupError) => (setCookies.length ? Object.assign(error, { setCookies: [...setCookies] }) : error)
  const taken = (): SubmitResult => ({ ok: true, message: RECEIVED, ...(setCookies.length ? { setCookies: [...setCookies] } : {}) })
  let userData: Record<string, unknown> = {}
  for (const check of o.checks) {
    let result
    try {
      result = (await withOwnResponseHeaders(r, () => check({ data: details, answers, email, req: r, payload }))) ?? {}
      setCookies.push(...cookiesOf(result.setCookies))
    } catch (error) {
      payload.logger.error({ err: safeError(error), msg: 'signup: a site check failed, so refused' })
      throw withCookies(new SignupError('checkFailed', 'We couldn\'t take your request just now. Please try again later.', 503))
    }
    if (result.refuse) throw withCookies(new SignupError('refused', result.refuse))
    if (result.flag) flags.push(result.flag)
    if (result.userData) userData = { ...userData, ...result.userData }
  }

  const scope = o.scopeField ? await (o.scopeFor?.(r) ?? null) : null
  if (o.scopeField && (scope === null || scope === undefined)) throw withCookies(new SignupError('closed', 'Sign-up is closed for now.', 403))

  // Before anything that depends on the address: a request that couldn't be saved is refused here, in every case.
  try {
    await checkRequest(payload, r, { email, status: 'unverified', details, ...(o.scopeField ? { [o.scopeField]: scope } : {}) })
  } catch (error) {
    throw error instanceof SignupError ? withCookies(error) : error
  }

  // From here on, what happens depends on the address, so the time to the answer mustn't. The clock starts now, after
  // the checks, so a slow check can't use it up.
  const answerAt = performance.now() + o.answerAfterMs
  const token = newToken()
  const locale = localeOf(payload, r)
  const sc = (scope ?? null) as ID | null
  const stored = (async (): Promise<Outcome | null> => {
    // Per-email limit: past it, quietly do nothing (the same answer as any other request).
    if (!(await allowed(payload, 'email', email, r))) return null
    // Once for each request, before the transaction, so a retry after a write conflict doesn't ask again.
    const held = await isHeld(payload, email, sc, r)
    // Requests for one address at the same moment can collide on its open request. In a transaction of our own, the
    // one turned away runs again. A caller's transaction is the caller's to retry.
    const save = () => transaction(payload, r, async (tx) => {
      const rq = asReq(payload, tx)
      const result = await addressOutcome(payload, rq, email, { held })
      if (result.outcome !== 'verify') return result
      const request = {
        email,
        status: 'unverified',
        details,
        locale,
        flag: flags.join('; ') || null,
        userData,
        user: null,
        tokenHash: hashToken(payload.secret, token),
        tokenExpires: new Date(Date.now() + o.linkHours * HOUR).toISOString(),
        ...(o.scopeField ? { [o.scopeField]: scope } : {}),
      }
      // One open request per address: a repeat before confirming replaces the earlier one (new details, new link).
      if (result.open) await payload.update({ collection: o.requests as CollectionSlug, id: result.open.id, data: request as never, ...sys, context: internal, req: rq })
      else await payload.create({ collection: o.requests as CollectionSlug, data: request as never, ...sys, context: internal, req: rq })
      return result
    })
    if (r.transactionID) return save()
    return retryWriteConflict(save)
  })()

  // The email starts as soon as the work is saved. The answer never waits for it.
  const mailed = stored.then(
    async (outcome) => {
      if (!outcome) return
      const name = typeof details.name === 'string' ? details.name : undefined
      await sendOutcome(payload, r, outcome, { email, name, locale, scope: sc, token })
    },
    // Saving failed: there's nothing to send, and the failure is thrown below.
    () => undefined,
  )
  await answerOnTime(payload, answerAt, stored, mailed)
  return taken()
}

/**
 * Send a new confirmation link for a request that hasn't been confirmed. For staff: the answer says what happened,
 * held addresses included, so a host must not pass it on to a visitor. It refuses as `submitSignup` does (the mode, the
 * site-wide limit), counts against the same per-email limit, and then asks `holdAddress` and `addressOutcome` just as
 * a request would. The earlier link stops working. The answer comes after `answerAfterMs`, and the email goes in the
 * background. A failed save leaves the old link as it was and throws.
 */
export async function resendSignup(payload: Payload, requestId: ID, req: Req = {}): Promise<{ ok: true; message: string }> {
  const o = signupOf(payload)
  const r = await requestFor(payload, req)
  const request = (await payload.findByID({ collection: o.requests as CollectionSlug, id: requestId, ...sys, disableErrors: true, req: asReq(payload, r) }).catch(() => null)) as Doc | null
  if (!request) throw new SignupError('notFound', 'That request wasn\'t found.', 404)
  if (request.status !== 'unverified') throw new SignupError('notUnverified', 'Only a request that hasn\'t been confirmed yet can get a new link.', 409)
  const { mode, message } = await currentMode(payload)
  if (mode === 'closed' || mode === 'invite-only') throw new SignupError(mode === 'closed' ? 'closed' : 'inviteOnly', message ?? 'Sign-up is closed for now.', 403)
  if (!(await allowed(payload, 'site', 'all', r))) throw new SignupError('busy', 'Too many sign-up emails right now. Try again in an hour.', 429)

  const email = request.email as string
  const scope = (o.scopeField ? idOf(request[o.scopeField]) : null) as ID | null
  const answerAt = performance.now() + o.answerAfterMs
  const token = newToken()
  // What the email carries comes from the request as it is inside the transaction, since a repeat sign-up for the
  // address can change the open request in place after the first read above.
  let locale: string | null = null
  let name: string | undefined
  const changed = () => new SignupError('notUnverified', 'That request changed while the link was being sent. Open it again and retry.', 409)
  const stored = (async (): Promise<{ result: Outcome | null; message: string }> => {
    if (!(await allowed(payload, 'email', email, r))) return { result: null, message: 'Not sent: too many sign-up emails for this address in the last hour. Try again later.' }
    const held = await isHeld(payload, email, scope, r)
    const save = () => transaction(payload, r, async (tx) => {
      const rq = asReq(payload, tx)
      const result = await addressOutcome(payload, rq, email, { held })
      if (result.outcome === 'nothing') return { result, message: result.reason === 'held' ? 'Not sent: this address is held.' : 'Not sent: this request was declined.' }
      if (result.outcome === 'hasAccount') return { result, message: 'Not sent: this address already has an account (they were told).' }
      // Another request has taken the address's open place since the button was shown.
      if (result.open?.id !== request.id) throw new SignupError('notUnverified', 'Only a request that hasn\'t been confirmed yet can get a new link.', 409)
      // Read it again here. A repeat sign-up updates the open request in place, so the same id can hold another site.
      const current = (await payload.findByID({ collection: o.requests as CollectionSlug, id: request.id as ID, ...sys, disableErrors: true, req: rq }).catch(() => null)) as Doc | null
      if (!current || current.status !== 'unverified' || current.email !== email) throw changed()
      if ((o.scopeField ? idOf(current[o.scopeField]) : null) !== scope) throw changed()
      locale = typeof current.locale === 'string' ? current.locale : null
      name = typeof current.details?.name === 'string' ? current.details.name : undefined
      const data = { tokenHash: hashToken(payload.secret, token), tokenExpires: new Date(Date.now() + o.linkHours * HOUR).toISOString() }
      await payload.update({ collection: o.requests as CollectionSlug, id: request.id as ID, data: data as never, ...sys, context: internal, req: rq })
      return { result, message: 'A new link is on its way.' }
    })
    return r.transactionID ? save() : retryWriteConflict(save)
  })()
  const mailed = stored.then(
    async ({ result }) => {
      if (result) await sendOutcome(payload, r, result, { email, name, locale, scope, token })
    },
    () => undefined,
  )
  await answerOnTime(payload, answerAt, stored, mailed)
  return { ok: true, message: (await stored).message }
}

/**
 * Hold the answer, or the failure, until `answerAt`. It also waits for the saving, so a request that couldn't be saved
 * is never answered as taken, but never for the email. `waitUntil` is given the rest of the work for every request,
 * whatever it is, so a serverless host keeps running until it's done.
 */
export async function answerOnTime(payload: Payload, answerAt: number, stored: Promise<unknown>, mailed: Promise<unknown>) {
  const o = signupOf(payload)
  let finished = false
  const work = mailed
    .catch((error: unknown) => payload.logger.error({ err: safeError(error), msg: 'signup: work after a request failed' }))
    .then(() => void (finished = true))
  if (o.waitUntil) {
    try {
      o.waitUntil(work)
    } catch (error) {
      payload.logger.error({ err: safeError(error), msg: 'signup: waitUntil failed, so an email still sending may be lost on a serverless host' })
    }
  }
  try {
    await stored
  } finally {
    await waitUntilTime(answerAt)
    if (!finished && !o.waitUntil) payload.logger.warn({ msg: 'signup: an email was still sending when the request was answered. On a serverless host, set `waitUntil`, or it can be lost.' })
  }
}

// ---------------------------------------------------------------------------------------------
// Verify

export type RequestDetail = { name: string; label: string; value: string }

/** A field's label as written in the config, in plain text. Labels given per language use English, then any. */
function labelOf(field: Record<string, any>): string { // eslint-disable-line @typescript-eslint/no-explicit-any
  const l = field.label
  if (typeof l === 'string' && l) return l
  if (l && typeof l === 'object') {
    const text = [l.en, ...Object.values(l)].find((v) => typeof v === 'string' && v)
    if (text) return text as string
  }
  return String(field.name).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase())
}

/** A stored value as words: select values show their option's label, yes/no for checkboxes, dates as dates. */
function showValue(field: Record<string, any>, value: unknown): string | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (value === null || value === undefined || value === '') return null
  const one = (v: unknown) => {
    const option = Array.isArray(field.options) ? field.options.find((x: unknown) => (typeof x === 'object' && x ? (x as Doc).value : x) === v) : undefined
    if (option && typeof option === 'object') return typeof option.label === 'string' ? option.label : String(v)
    return String(v)
  }
  if (field.type === 'checkbox') return value ? 'Yes' : 'No'
  if (field.type === 'date' && typeof value === 'string') {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? value : d.toISOString().slice(0, 10)
  }
  if (Array.isArray(value)) return value.every((v) => ['string', 'number'].includes(typeof v)) ? value.map(one).join(', ') : null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return one(value)
  return null
}

/**
 * What the person asked for, from the link, so the confirm page can show it before they press the button: the
 * email, and the fields the site listed in `confirmShows`, as words. Only those: a mistyped address sends the link
 * to a stranger. Hidden fields and fields with their own read access are never shown, even when listed. Answers
 * meant only for checks were never stored, and what checks set for the account isn't shown. It only reads: the
 * link still works afterwards. An unknown, used or expired link gets the same `badLink` refusal as confirming would.
 * `countAttempt: false` is for a page that just counted one through `verifySignup`.
 */
export async function readSignupRequest(
  payload: Payload,
  input: { token?: unknown },
  req: Req = {},
  { countAttempt = true }: { countAttempt?: boolean } = {},
): Promise<{ email: string; details: RequestDetail[] }> {
  const o = signupOf(payload)
  const r = await requestFor(payload, req)
  const address = o.clientAddress(r)
  if (countAttempt && address !== null && !(await allowed(payload, 'verify', address, r))) throw new SignupError('busy', 'Too many tries. Please try again in an hour.', 429)
  const bad = new SignupError('badLink', 'This link has expired or was already used. You can ask again from the sign-up page.')
  const token = input?.token
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw bad
  const scoped = await linkScope(o, r)
  if (!scoped) throw bad
  const where: Where = { and: [{ tokenHash: { equals: hashToken(payload.secret, token) } }, { status: { equals: 'unverified' } }, ...scoped] }
  const request = ((await payload.find({ collection: o.requests as CollectionSlug, where, limit: 1, pagination: false, ...sys, req: asReq(payload, r) })).docs as Doc[])[0]
  if (!request || !request.tokenExpires || new Date(request.tokenExpires).getTime() < Date.now()) throw bad
  // A held address answers as an expired link does and shows nothing. Reading never deletes: confirming drops the request.
  if (await isHeld(payload, request.email as string, (o.scopeField ? idOf(request[o.scopeField]) : null) as ID | null, r)) throw bad
  const stored = (request.details ?? {}) as Record<string, unknown>
  const details: RequestDetail[] = []
  const listed = new Set(o.confirmShows)
  for (const field of o.fields as Record<string, any>[]) { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (typeof field.name !== 'string' || !listed.has(field.name) || field.admin?.hidden || field.hidden || field.access?.read) continue
    const value = showValue(field, stored[field.name])
    if (value !== null) details.push({ name: field.name, label: labelOf(field), value })
  }
  return { email: request.email as string, details }
}

/**
 * A link works only on the site it was asked on: with `scopeField`, token lookups also match the request's site
 * from `scopeFor`. No site, or a `scopeFor` that throws, gives null and the caller refuses the link as unknown, so a
 * link from one site never confirms or shows a request on another. Without `scopeField`, nothing is added.
 */
async function linkScope(o: ReturnType<typeof signupOf>, r: Req): Promise<Where[] | null> {
  if (!o.scopeField) return []
  try {
    const scope = await (o.scopeFor?.(r) ?? null)
    return scope === null || scope === undefined ? null : [{ [o.scopeField]: { equals: scope } }]
  } catch {
    return null
  }
}

export type VerifyInput = { token?: unknown; password?: unknown }
/**
 * What a confirm answers: `active` in open mode or when approved automatically. `next` is a same-site relative path,
 * there only when the site's `afterConfirm` gave a valid one. `setCookies` is there only when a confirm check asked for cookies.
 */
export type VerifyResult = { status: 'pending' | 'active'; next?: string; setCookies?: string[] }

/**
 * Confirm the email from the link, choosing the account's password: only the person with the inbox can do this,
 * so the account belongs to the address's owner. The account is made now: waiting for approval, or (open mode)
 * active at once. If sign-up was shut since they asked, the request still waits for staff.
 *
 * In approval mode with `autoApprove`, a confirmed request is then put to the site's rule (`approveIfClear`). Staff
 * are told (`notifyStaff`) only about a request that is left waiting.
 */
export async function verifySignup(payload: Payload, input: VerifyInput, req: Req = {}): Promise<VerifyResult> {
  const o = signupOf(payload)
  const r = await requestFor(payload, req)
  const address = o.clientAddress(r)
  // Without a known address the limit is skipped: a link can't be guessed, and a shared count would let one visitor
  // stop everyone confirming.
  if (address !== null && !(await allowed(payload, 'verify', address, r))) throw new SignupError('busy', 'Too many tries. Please try again in an hour.', 429)
  const bad = new SignupError('badLink', 'This link has expired or was already used. You can ask again from the sign-up page.')
  const token = input?.token
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw bad
  const password = typeof input?.password === 'string' ? input.password : ''
  if (password.length < o.minPasswordLength) throw new SignupError('password', `Please choose a password of at least ${o.minPasswordLength} characters.`)
  if (password.length > 256) throw new SignupError('password', 'Please choose a password of 256 characters or fewer.')
  const { mode } = await currentMode(payload)
  const scoped = await linkScope(o, r)
  if (!scoped) throw bad

  // Cookies confirm checks ask for go out with the answer, refusals included, as at request time.
  const setCookies: string[] = []
  const withCookies = (error: SignupError) => (setCookies.length ? Object.assign(error, { setCookies: [...setCookies] }) : error)
  let queued: Req | null = null
  const result = await transaction(payload, r, async (tx) => {
    const rq = asReq(payload, tx)
    const where: Where = { and: [{ tokenHash: { equals: hashToken(payload.secret, token) } }, { status: { equals: 'unverified' } }, ...scoped] }
    const request = ((await payload.find({ collection: o.requests as CollectionSlug, where, limit: 1, pagination: false, ...sys, req: rq })).docs as Doc[])[0]
    if (!request || !request.tokenExpires || new Date(request.tokenExpires).getTime() < Date.now()) throw bad
    // A held address answers as an expired link does, and its request is dropped, so lifting the hold lets a new
    // request continue. This comes before anything that could tell the person more (an account, a check).
    if (await isHeld(payload, request.email as string, (o.scopeField ? idOf(request[o.scopeField]) : null) as ID | null, r)) {
      await payload.delete({ collection: o.requests as CollectionSlug, id: request.id as ID, ...sys, context: internal, req: rq })
      return { status: 'held' as const, request }
    }
    // An account made for this address since they asked (an invitation, say): theirs already; nothing to make.
    const existing = await payload.count({ collection: o.users as CollectionSlug, where: { email: { equals: request.email } }, overrideAccess: true, req: rq })
    if (existing.totalDocs) throw new SignupError('hasAccount', 'This address already has an account. Sign in, or set a new password if you\'ve forgotten it.', 409)
    const details = (request.details ?? {}) as Record<string, unknown>
    // The site's checks again, now that the person is here: what changed since they asked counts.
    let flag: string | null = (request.flag as string | null) ?? null
    let userData = (request.userData ?? {}) as Record<string, unknown>
    for (const check of o.confirmChecks) {
      let result
      try {
        result = (await withOwnResponseHeaders(r, () => check({ data: details, email: request.email, flag, req: r, payload }))) ?? {}
        setCookies.push(...cookiesOf(result.setCookies))
      } catch (error) {
        // Fail closed, and leave the request as it was, so the same link works once the check does.
        payload.logger.error({ err: safeError(error), msg: 'signup: a confirm check failed, so refused for now' })
        throw withCookies(new SignupError('checkFailed', 'We couldn\'t finish this just now. Please try the same link again later.', 503))
      }
      if (result.refuse) {
        // A refusal is a decline: the link stops working and asking again changes nothing for the retention time.
        await payload.update({ collection: o.requests as CollectionSlug, id: request.id, data: { status: 'declined', decidedAt: new Date().toISOString(), tokenHash: null, tokenExpires: null } as never, ...sys, context: internal, req: rq })
        return { status: 'refused' as const, request, message: result.refuse }
      }
      if (result.flag) flag = [flag, result.flag].filter(Boolean).join('; ')
      if (result.userData) userData = { ...userData, ...result.userData }
    }
    const user = (await payload.create({
      collection: o.users as CollectionSlug,
      data: { ...o.toUser(details), ...userData, email: request.email, password, signupStatus: 'pending' } as never,
      ...sys,
      context: internal,
      req: rq,
    })) as Doc
    const verified = { ...request, flag, userData, status: 'pending', user: user.id, verifiedAt: new Date().toISOString(), tokenHash: null, tokenExpires: null }
    if (mode === 'open') {
      const decided = await decide(payload, verified, 'approved', tx)
      queued = tx
      await payload.update({ collection: o.requests as CollectionSlug, id: request.id, data: decided as never, ...sys, context: internal, req: rq })
      return { status: 'active' as const, request }
    }
    await payload.update({ collection: o.requests as CollectionSlug, id: request.id, data: verified as never, ...sys, context: internal, req: rq })
    return { status: 'pending' as const, request }
  }).catch(async (error: unknown) => {
    // Two confirms of one link at once (a double click): the database refuses the slower one. Once the faster one
    // has used the link, the slower one is told so, as any used link is, instead of a 500.
    if (!(error instanceof SignupError) && (await linkUsed(payload, token))) throw bad
    throw error
  })

  // Held: dropped and committed, and answered exactly as an expired link is.
  if (result.status === 'held') throw bad
  // Refused at confirm: the decline is committed, then the person is told why. No account was made.
  if (result.status === 'refused') throw withCookies(new SignupError('refused', result.message))
  const name = typeof result.request.details?.name === 'string' ? result.request.details.name : undefined
  const email = result.request.email as string
  // The request's own language and site, never the confirming visitor's.
  const locale = typeof result.request.locale === 'string' ? result.request.locale : null
  const scope = (o.scopeField ? idOf(result.request[o.scopeField]) : null) as ID | null
  let status: 'pending' | 'active' = result.status
  if (status === 'pending') {
    // Inside a caller's transaction nothing is committed yet, and a failed approval would roll the caller's work
    // back, so the request waits for staff.
    const left = r.transactionID ? 'waiting' : await approveIfClear(payload, result.request.id as ID, mode, r)
    if (left === null) status = 'active'
    else {
      await send(payload, email, () => o.emails.pending({ email, name, locale, scope, req: r, payload }))
      if (o.notifyStaff) {
        // The request as it is now, without the link's hash or what checks set for the account.
        const now = (await payload.findByID({ collection: o.requests as CollectionSlug, id: result.request.id as ID, ...sys, disableErrors: true, req: asReq(payload, r) }).catch(() => null)) as Doc | null
        const { tokenHash: _hash, userData: _data, ...request } = now ?? { id: result.request.id }
        await tellStaff(payload, { about: 'request', reason: left, request, url: adminURL(payload, o.requests, result.request.id as ID), locale, scope }, r)
      }
    }
  }
  // Approved (open mode): `decide` queued the email; it goes now that the transaction has committed.
  else if (queued) await flushAfterCommit(queued)
  const next = await whereNext(payload, result.request, status, r)
  return { status, ...(next ? { next } : {}), ...(setCookies.length ? { setCookies: [...setCookies] } : {}) }
}

/**
 * Where the site wants the person sent after confirming, from `afterConfirm`, once the confirm has committed and
 * automatic approval has run. Only a same-site relative path counts. A throw, a rejection, nothing, or any other value
 * gives null and the plugin's own page; the log never holds the value. The confirm is never undone.
 */
async function whereNext(payload: Payload, request: Doc, status: 'pending' | 'active', r: PayloadRequest): Promise<string | null> {
  const o = signupOf(payload)
  if (!o.afterConfirm) return null
  try {
    // The request as it is now: the one read at confirm was read before its account was made.
    const userID = idOf(((await payload.findByID({ collection: o.requests as CollectionSlug, id: request.id as ID, ...sys, disableErrors: true, req: asReq(payload, r) })) as Doc | null)?.user)
    const found = userID === null ? null : ((await payload.findByID({ collection: o.users as CollectionSlug, id: userID, ...sys, disableErrors: true, req: asReq(payload, r) })) as Doc | null)
    if (!found) return null
    // Payload's read already leaves out the hash and salt. Anything secret-shaped is taken out again here.
    const { hash: _hash, salt: _salt, password: _password, resetPasswordToken: _reset, _verificationToken: _verify, sessions: _sessions, ...user } = found
    const answer = await o.afterConfirm({ user, status, req: r, payload })
    const path = localPath(answer)
    if (path === null && answer !== null && answer !== undefined) payload.logger.warn({ msg: 'signup: afterConfirm gave a path that isn\'t a same-site relative path' })
    return path
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: afterConfirm failed, so the plugin\'s own page is shown' })
    return null
  }
}

/**
 * Automatic approval, after a confirm has committed. Null means approved. Otherwise the request is still waiting, and
 * the answer says why, for the staff notice. It fails closed: only approval mode, a waiting request no check flagged,
 * an account that is there and waiting, and an answer of exactly `true` from the site's `autoApprove` approve. The
 * approval is the save staff make, changing Status to Approved, so `decide`, `onApprove`, the approved email and the
 * site's own hooks on the collection all run as they do for a person. It carries no user, so "Decided by" stays empty.
 * If that save fails (`onApprove` refused, or staff decided in the same moment), nothing changes.
 */
async function approveIfClear(payload: Payload, id: ID, mode: SignupMode, r: PayloadRequest): Promise<StaffReason | null> {
  const o = signupOf(payload)
  if (!o.autoApprove || mode !== 'approval') return 'waiting'
  try {
    const request = (await payload.findByID({ collection: o.requests as CollectionSlug, id, ...sys, disableErrors: true })) as Doc | null
    if (!request || request.status !== 'pending') return 'failed'
    if (request.flag) return 'flagged'
    const userID = idOf(request.user)
    const user = userID === null ? null : ((await payload.findByID({ collection: o.users as CollectionSlug, id: userID, ...sys, disableErrors: true })) as Doc | null)
    if (!user || user.signupStatus !== 'pending') return 'failed'
    const { tokenHash: _hash, userData: _data, ...shown } = request
    if ((await o.autoApprove({ request: shown, user, req: r, payload })) !== true) return 'notApproved'
    // A request of its own with no user: the confirming visitor never becomes the reviewer, signed in or not.
    await payload.update({ collection: o.requests as CollectionSlug, id, data: { status: 'approved' } as never, ...sys, req: { headers: r.headers, user: null } })
    return null
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'signup: a request was not approved automatically, so it waits for staff' })
    return 'failed'
  }
}

/**
 * Whether a link that just failed to confirm was used by another confirm. Waits up to about two seconds for that
 * confirm to finish; a link still open after that wasn't used, and the original error stands.
 */
async function linkUsed(payload: Payload, token: string): Promise<boolean> {
  const o = signupOf(payload)
  const where: Where = { and: [{ tokenHash: { equals: hashToken(payload.secret, token) } }, { status: { equals: 'unverified' } }] }
  for (let i = 0; i < 20; i++) {
    try {
      if ((await payload.count({ collection: o.requests as CollectionSlug, where, overrideAccess: true })).totalDocs === 0) return true
    } catch {
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

// ---------------------------------------------------------------------------------------------
// Decide

/**
 * Approve or decline a waiting request, inside the caller's transaction: approving runs the site's `onApprove` and then
 * activates the account; declining deletes the account (it never signed in). Returns the request's new data. The
 * email goes after the transaction commits; a failed email is logged and doesn't undo the decision.
 *
 * `onApprove` runs while the account still can't sign in, so a refusal leaves it waiting. Without a transaction (a
 * host that set `allowWithoutTransactions`), the account is activated only once the request is saved as approved, by
 * the requests collection's afterChange, and if that fails the account and the request are both set back to waiting.
 */
export async function decide(payload: Payload, request: Doc, to: 'approved' | 'declined', req: Req): Promise<Doc> {
  const o = signupOf(payload)
  const userID = idOf(request.user)
  const by = req.user && req.user.collection === o.users ? idOf(req.user) : null
  const r = asReq(payload, req)
  const name = typeof request.details?.name === 'string' ? request.details.name : undefined
  const locale = typeof request.locale === 'string' && request.locale ? request.locale : null
  const scope = (o.scopeField ? idOf(request[o.scopeField]) : null) as ID | null
  if (to === 'approved') {
    if (userID === null) throw new SignupError('noAccount', 'This request has no account to approve.')
    const user = (await payload.findByID({ collection: o.users as CollectionSlug, id: userID, ...sys, disableErrors: true, req: r })) as Doc | null
    if (!user) throw new SignupError('noAccount', 'This request has no account to approve.')
    // Every check before the account can sign in: a refusal here leaves it waiting, with or without a transaction.
    await o.onApprove?.({ user: { ...user, signupStatus: 'active' }, request, scope, req: r, payload })
    const activate = () => payload.update({ collection: o.users as CollectionSlug, id: userID, data: { signupStatus: 'active' } as never, ...sys, req: r })
    // Payload leaves a promise of nothing on `req.transactionID` when the database has no transactions, so await it.
    if (await req.transactionID) await activate()
    else after(req, () => activateOrUndo(payload, request.id as ID, userID, activate))
    after(req, () => send(payload, request.email, () => o.emails.approved({ email: request.email, name, signInURL: urls(payload).signIn, locale, scope, req: r, payload })))
  } else {
    if (userID !== null) await payload.delete({ collection: o.users as CollectionSlug, id: userID, ...sys, req: r })
    const note = typeof request.note === 'string' && request.note.trim() ? request.note.trim() : undefined
    after(req, () => send(payload, request.email, () => o.emails.declined({ email: request.email, name, note, locale, scope, req: r, payload })))
  }
  return { ...request, status: to, decidedAt: new Date().toISOString(), decidedBy: by, user: to === 'declined' ? null : userID, tokenHash: null, tokenExpires: null }
}

/**
 * Without a transaction: activate the account now that the request is saved as approved. If that fails, set the
 * account and the request back to waiting, so staff can decide again, then throw. A step that can't be undone is logged.
 */
async function activateOrUndo(payload: Payload, requestID: ID, userID: ID, activate: () => Promise<unknown>) {
  const o = signupOf(payload)
  try {
    await activate()
  } catch (error) {
    await payload
      .update({ collection: o.users as CollectionSlug, id: userID, data: { signupStatus: 'pending' } as never, ...sys, context: internal })
      .catch((e: unknown) => payload.logger.error({ err: safeError(e), msg: 'signup: an account whose approval failed was not set back to waiting' }))
    await payload
      .update({ collection: o.requests as CollectionSlug, id: requestID, data: { status: 'pending', decidedAt: null, decidedBy: null } as never, ...sys, context: internal })
      .catch((e: unknown) => payload.logger.error({ err: safeError(e), msg: 'signup: a request whose approval failed was not set back to waiting' }))
    throw error
  }
}

/**
 * Emails `decide` leaves for after the work is saved. They're kept on the request object itself (Payload gives
 * each hook its own context object, but the same req), and sent by the requests collection's afterChange, or by
 * the plugin's own flows once their transaction commits. Work that rolls back never reaches afterChange.
 */
const QUEUE = Symbol.for('signup.afterCommit')
type Queued = { [QUEUE]?: (() => Promise<unknown>)[] }
function after(req: Req, fn: () => Promise<unknown>) {
  const r = req as Queued
  ;(r[QUEUE] ??= []).push(fn)
}

/** Send what `decide` queued on this request. */
export async function flushAfterCommit(req: Req) {
  const jobs = ((req as Queued)[QUEUE] ?? []).splice(0)
  for (const job of jobs) await job()
}

// ---------------------------------------------------------------------------------------------
// Retention

/**
 * Delete what's past its time: requests decided, abandoned or never confirmed more than `retentionDays` ago, and
 * rate-limit counts older than a day. Waiting requests are kept until
 * someone decides them. With sign-in help on, also failure records older than 7 days and help requests past their
 * own retention. Run it daily, from the site's scheduled job.
 */
export async function pruneSignupRequests(payload: Payload, now = new Date()): Promise<{ requests: number; attempts: number; signInFailures: number; helpRequests: number }> {
  const o = signupOf(payload)
  const cutoff = new Date(now.getTime() - o.retentionDays * DAY).toISOString()
  const where: Where = {
    or: [
      { and: [{ status: { in: ['approved', 'declined'] } }, { decidedAt: { less_than: cutoff } }] },
      { and: [{ status: { equals: 'unverified' } }, { createdAt: { less_than: cutoff } }] },
    ],
  }
  const old = (await payload.find({ collection: o.requests as CollectionSlug, where, pagination: false, ...sys })).docs as Doc[]
  // Unconfirmed requests have no account (one is made only on confirming); declined ones lost theirs at the decision.
  for (const request of old) await payload.delete({ collection: o.requests as CollectionSlug, id: request.id as ID, ...sys })
  const attempts = await payload.delete({ collection: o.attempts as CollectionSlug, where: { at: { less_than: new Date(now.getTime() - DAY).toISOString() } }, ...sys })
  return { requests: old.length, attempts: attempts.docs.length, ...(await pruneSignInHelp(payload, now)) }
}
