import { APIError, AuthenticationError, Forbidden, LockedAuth, type Access, type CollectionConfig, type Config, type Plugin } from 'payload'

import { attemptsCollection, failuresCollection, helpCollection, requestsCollection, settingsGlobal, signupStatusField } from './collections.js'
import { defaultEmails } from './emails.js'
import { makeSignupEndpoints, signInHelpEndpoints } from './endpoints.js'
import { flushAfterCommit } from './flow.js'
import { MODES, type ResolvedSignup, type SignupMode, type SignupPluginOptions } from './types.js'
import { recordSignInFailure } from './signInHelp.js'
import { noClientAddress, refuseUnique, safeError, validEmail } from './util.js'

/** Where the address typed at sign-in is kept on the request's context, so a failure can be recorded after the fact. */
const TYPED = 'signupSignInEmail'
const wholeFrom = (n: unknown, least: number) => Number.isInteger(n) && (n as number) >= least

/** The site's lock on the mode: an option, else `SIGNUP_MODE`. An unknown value locks it closed (fail shut). */
const lockedMode = (forced: SignupPluginOptions['forceMode']): SignupMode | null => {
  const v = forced === undefined ? process.env.SIGNUP_MODE?.trim() : forced
  if (!v) return null
  return MODES.includes(v as SignupMode) ? (v as SignupMode) : 'closed'
}

/**
 * Fail closed: approving, declining and confirming each write more than one document, so without transactions a
 * failure part-way could leave them out of step. The host may accept that by name, with `allowWithoutTransactions`.
 */
async function refuseWithoutTransactions(payload: Parameters<NonNullable<Config['onInit']>>[0], allowed: boolean): Promise<void> {
  if (allowed) return
  const id = await payload.db.beginTransaction?.().catch(() => null)
  if (id) {
    await payload.db.rollbackTransaction(id).catch(() => undefined)
    return
  }
  throw new Error('Sign-up: this database has no transactions (MongoDB needs a replica set). Use one, or set `allowWithoutTransactions: true` to start anyway.')
}

/**
 * Sign-up: a request form's back end with four modes (open, approval, invite-only, closed), email verification,
 * a staff queue, and retention. It adds `signupStatus` to the auth collection, and refuses sign-in to any account
 * that isn't active.
 */
export const signupPlugin =
  (options: SignupPluginOptions): Plugin =>
  (config: Config): Config => {
    const users = options.users ?? config.admin?.user ?? 'users'
    const help = options.signInHelp === true ? {} : options.signInHelp || null
    const o: ResolvedSignup = {
      users,
      requests: options.slugs?.requests ?? 'signup-requests',
      settings: options.slugs?.settings ?? 'signup-settings',
      attempts: options.slugs?.attempts ?? 'signup-attempts',
      failures: options.slugs?.signInFailures ?? 'sign-in-failures',
      help: options.slugs?.signInHelp ?? 'sign-in-help',
      signInHelp: help && { stepUpAfter: help.stepUpAfter ?? 3, stepUpWindowMinutes: help.stepUpWindowMinutes ?? 60, helpAfterRuns: help.helpAfterRuns ?? 2, retentionDays: help.retentionDays ?? 90, sites: help.sites },
      autoApprove: options.autoApprove,
      notifyStaff: options.notifyStaff,
      fields: options.fields ?? [],
      checks: options.checks ?? [],
      confirmChecks: options.confirmChecks ?? [],
      toUser: options.toUser ?? ((data) => (typeof data.name === 'string' ? { name: data.name } : {})),
      onApprove: options.onApprove,
      afterConfirm: options.afterConfirm,
      holdAddress: options.holdAddress,
      emails: { ...defaultEmails, ...options.emails },
      urls: options.urls,
      rateLimit: options.rateLimit,
      limits: { address: 5, email: 3, site: 200, verify: 20, help: 5, helpEmail: 3, helpSite: 20, staffNotice: 30, ...options.limits },
      clientAddress: options.clientAddress ?? noClientAddress,
      allowWithoutTransactions: options.allowWithoutTransactions === true,
      verifyHuman: options.verifyHuman,
      manage: options?.access?.manage as Access,
      scopeField: options.scopeField,
      scopeFor: options.scopeFor,
      retentionDays: options.retentionDays ?? 90,
      linkHours: options.linkHours ?? options.verifyHours ?? 48,
      confirmShows: options.confirmShows ?? [],
      minPasswordLength: options.minPasswordLength ?? 10,
      forceMode: lockedMode(options.forceMode),
      adminGroup: options.adminGroup ?? 'Sign-up',
      answerAfterMs: options.answerAfterMs ?? 2000,
      waitUntil: options.waitUntil,
    }
    if (!Number.isInteger(o.answerAfterMs) || o.answerAfterMs < 500 || o.answerAfterMs > 10_000)
      throw new Error('Sign-up: `answerAfterMs` must be a whole number of milliseconds from 500 to 10000.')
    if (!Number.isInteger(o.linkHours) || o.linkHours < 1 || o.linkHours > 168 || (options.verifyHours !== undefined && options.linkHours !== undefined && options.verifyHours !== options.linkHours))
      throw new Error(options.verifyHours !== undefined && options.linkHours !== undefined && options.verifyHours !== options.linkHours ? 'Sign-up: `verifyHours` is the old name of `linkHours`; give one, or the same value for both.' : 'Sign-up: `linkHours` must be a whole number of hours from 1 to 168.')
    // Fail closed: without it, every signed-in member (children included) could read and decide the queue.
    if (typeof o.manage !== 'function') throw new Error('Sign-up: give `access.manage`, saying who may see and decide sign-up requests and change the mode.')
    if (o.scopeField && !o.scopeFor) throw new Error('Sign-up: with `scopeField`, give `scopeFor` so each request knows its site.')
    if (o.autoApprove !== undefined && typeof o.autoApprove !== 'function') throw new Error('Sign-up: `autoApprove` must be a function.')
    if (o.notifyStaff !== undefined && typeof o.notifyStaff !== 'function' && !(Array.isArray(o.notifyStaff) && o.notifyStaff.every((to) => typeof to === 'string' && validEmail(to))))
      throw new Error('Sign-up: `notifyStaff` must be a function or a list of email addresses.')
    if (o.signInHelp) {
      const h = o.signInHelp
      if (!wholeFrom(h.stepUpAfter, 1) || !wholeFrom(h.stepUpWindowMinutes, 1) || !wholeFrom(h.helpAfterRuns, 1) || !wholeFrom(h.retentionDays, 1))
        throw new Error('Sign-up: `signInHelp` numbers must be whole numbers of 1 or more.')
      // Fail closed: without it, a manager of one site could read the addresses typed on every other.
      if (o.scopeField && typeof h.sites !== 'function') throw new Error('Sign-up: with `scopeField` and `signInHelp`, give `signInHelp.sites`, saying which sites\' help requests a manager sees.')
    }

    const collections = config.collections ?? []
    const auth = collections.find((c) => c.slug === users)
    if (!auth?.auth) throw new Error(`Sign-up: "${users}" isn't an auth collection in this config. Set \`users\`.`)
    const own = [o.requests, o.attempts, ...(o.signInHelp ? [o.failures, o.help] : [])]
    const clash = collections.filter((c) => own.includes(c.slug)).map((c) => c.slug)
    if (clash.length || (config.globals ?? []).some((g) => g.slug === o.settings))
      throw new Error(`Sign-up: ${[...clash, o.settings].join(', ')} already exist in this config. Give Sign-up other slugs with \`slugs\`.`)

    const withStatus: CollectionConfig = {
      ...auth,
      fields: [...auth.fields, signupStatusField(o)],
      hooks: {
        ...auth.hooks,
        // Accounts come through sign-up (or from staff and the site's own code), never from a signed-out API call,
        // which would skip verifying and approval. The very first user is still allowed, so a new site can start.
        // Sign-up's own create on confirming is marked internal: it runs inside a REST request too.
        beforeOperation: [
          async ({ args, operation, req, context }) => {
            // Sign-in help: keep what was typed at sign-in for this operation only, so a failure can be recorded.
            if (o.signInHelp && context) {
              const typed = operation === 'login' ? (args as { data?: { email?: unknown } } | undefined)?.data?.email : undefined
              if (typeof typed === 'string') context[TYPED] = typed
              else delete context[TYPED]
            }
            if (operation !== 'create' || req.user || req.payloadAPI === 'local' || context?.signupInternal === true) return
            const { totalDocs } = await req.payload.count({ collection: users as never, overrideAccess: true })
            if (totalDocs > 0) throw new Forbidden(req.t)
          },
          ...(auth.hooks?.beforeOperation ?? []),
        ],
        // Payload runs this only after the password matched, so only the account's owner learns it's waiting.
        beforeLogin: [
          ({ user }) => {
            const status = (user as { signupStatus?: string }).signupStatus ?? 'active'
            if (status === 'active') return user
            throw new APIError(status === 'pending' ? 'Your account is waiting for approval. We\'ll email you when it\'s ready.' : 'This account can\'t sign in yet.', 403, { code: `signup-${status}` }, true)
          },
          ...(auth.hooks?.beforeLogin ?? []),
        ],
        // Payload runs this for REST requests that failed. A wrong password and an address nobody has both end in
        // the same error, and both are recorded against what was typed. With Payload's lock on (`maxLoginAttempts`),
        // a locked account answers with its own error instead, and that is recorded too, so an address with an
        // account counts the same as one without. Other refusals (a waiting account with the right password, an
        // unverified one) aren't failures. Recording never changes the answer.
        afterError: [
          ...(o.signInHelp
            ? [
                (async ({ context, error, req }) => {
                  const typed = context?.[TYPED]
                  if (typeof typed !== 'string' || !(error instanceof AuthenticationError || error instanceof LockedAuth)) return
                  delete context[TYPED]
                  await recordSignInFailure(req.payload, typed).catch((e: unknown) => req.payload.logger.error({ err: safeError(e), msg: 'signup: a failed sign-in was not recorded' }))
                }) satisfies NonNullable<NonNullable<CollectionConfig['hooks']>['afterError']>[number],
              ]
            : []),
          ...(auth.hooks?.afterError ?? []),
        ],
      },
    }
    const requests = requestsCollection(o)
    requests.hooks = { ...requests.hooks, afterChange: [async ({ req, doc }) => (await flushAfterCommit(req), doc)] }

    return {
      ...config,
      custom: { ...config.custom, signup: o },
      collections: [...collections.map((c) => (c.slug === users ? withStatus : c)), requests, attemptsCollection(o), ...(o.signInHelp ? [failuresCollection(o), helpCollection(o)] : [])],
      globals: [...(config.globals ?? []), settingsGlobal(o)],
      endpoints: [...(config.endpoints ?? []), ...makeSignupEndpoints(options.pageTheme), ...(o.signInHelp ? signInHelpEndpoints : [])],
      // Checked on the finished config, so a field or index another plugin adds counts too, then on the database.
      onInit: async (payload) => {
        await refuseUnique(payload)
        await refuseWithoutTransactions(payload, o.allowWithoutTransactions)
        await config.onInit?.(payload)
      },
    }
  }
