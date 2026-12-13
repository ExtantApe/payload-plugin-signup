import type { Access, Field, Payload, PayloadRequest } from 'payload'

export type ID = string | number
export type Req = Partial<PayloadRequest>

/**
 * How people get an account.
 * - `open`: anyone who verifies their email gets an active account.
 * - `approval`: verified requests wait as disabled accounts until staff approve or decline.
 * - `invite-only`: the form refuses; accounts come only from the site's own invitations.
 * - `closed`: the form refuses; nobody can ask.
 */
export type SignupMode = 'open' | 'approval' | 'invite-only' | 'closed'
export const MODES: SignupMode[] = ['open', 'approval', 'invite-only', 'closed']

/** A user's place in sign-up. Accounts are made on confirming, as `pending` (or `active` in open mode); accounts made any other way are `active`. */
export type SignupStatus = 'pending' | 'active'

/** A request's place in the queue. */
export type RequestStatus = 'unverified' | 'pending' | 'approved' | 'declined'

/** What a site check says about a request. Return nothing (or `{}`) to let it through. */
export type CheckResult = {
  /** Refuse, with this message shown to the person. Nothing is stored. */
  refuse?: string
  /** Let it through, but show this to staff in the queue (for example "minor"). */
  flag?: string
  /** Extra values for the new user (for example a minor flag), merged after `toUser`. */
  userData?: Record<string, unknown>
  /**
   * `Set-Cookie` header values for the response (for example a "stay blocked" cookie), refusals included. Sign-up's
   * endpoint sets them; `submitSignup` hands them back for a site's own form. Single-line strings only: anything
   * else is a broken check, and refuses.
   */
  setCookies?: string[]
}

/**
 * `data` is the request's details (kept); `answers` are for checks only and never stored. `req` is the request
 * itself, headers and all. A check typed to take less (a `Partial<PayloadRequest>`) fits too.
 */
export type Check = (args: { data: Record<string, unknown>; answers: Record<string, unknown>; email: string; req: PayloadRequest; payload: Payload }) => CheckResult | void | Promise<CheckResult | void>

/**
 * A check run again when the person confirms, before the account is made, for what can change in the meantime
 * (a domain blocked since, sign-up closed to a group). It sees the stored details and the request's flag, never
 * the check-only answers, which were never stored. A refusal declines the request; a check that throws refuses
 * for now and the link keeps working.
 */
export type ConfirmCheck = (args: { data: Record<string, unknown>; email: string; flag: string | null; req: PayloadRequest; payload: Payload }) => CheckResult | void | Promise<CheckResult | void>

export type Email = { subject: string; html: string; text: string }
/**
 * `locale` and `scope` are the request's own: worked out when it was asked, and for every later email read from the
 * stored request, never from whoever is confirming or deciding.
 */
export type EmailContext = { email: string; name?: string; locale: string | null; scope: ID | null; req: Req; payload: Payload }
export type Emails = {
  /** The link that proves they own the address. Sent for new requests (and again on a repeat). */
  verify: (ctx: EmailContext & { url: string; hours: number }) => Email | Promise<Email>
  /** After verifying, in approval mode: "we'll be in touch". */
  pending: (ctx: EmailContext) => Email | Promise<Email>
  /** Approved, or verified in open mode: "you're in". */
  approved: (ctx: EmailContext & { signInURL: string }) => Email | Promise<Email>
  /** Declined: polite, with the optional note staff wrote for them. */
  declined: (ctx: EmailContext & { note?: string }) => Email | Promise<Email>
  /**
   * Someone asked with an address that already has an account, active or still waiting for approval: sent instead of a
   * request, so the form never tells. `account.status` is all it is told about the account.
   */
  alreadyHasAccount: (ctx: EmailContext & { signInURL: string; resetURL: string; account: { status: 'active' | 'pending' } }) => Email | Promise<Email>
  /** To the `notifyStaff` addresses, when something is left for staff. The default names nobody: it gives the reason and the link. */
  staffNotice: (ctx: StaffNotice & { req: Req; payload: Payload }) => Email | Promise<Email>
}

/**
 * Why a confirmed request was left for staff.
 * - `waiting`: automatic approval wasn't tried (no `autoApprove`, the mode isn't approval, or a caller's transaction).
 * - `flagged`: a check flagged the request, so `autoApprove` wasn't asked.
 * - `notApproved`: `autoApprove` answered anything but `true`.
 * - `failed`: `autoApprove` threw, the account wasn't in the state expected, or the approval didn't go through.
 */
export type StaffReason = 'waiting' | 'flagged' | 'notApproved' | 'failed'

/** What staff are told about: a request left for them, with the reason, or a new sign-in help request. `url` opens it in the admin. */
export type StaffNotice =
  | { about: 'request'; reason: StaffReason; request: Record<string, unknown>; url: string; locale: string | null; scope: ID | null }
  | { about: 'signInHelp'; help: Record<string, unknown>; url: string; locale: string | null; scope: ID | null }

/** Whether a sign-in try for an address should pass the site's extra check first. `unknown`: the record couldn't be read. */
export type StepUp = 'yes' | 'no' | 'unknown'

export type SignInHelpOptions = {
  /** Failed sign-ins for one typed address, inside the window, before `needsStepUp` answers `yes`. Default 3. */
  stepUpAfter?: number
  /** How far back those failures count, in minutes. Default 60. */
  stepUpWindowMinutes?: number
  /** Runs of failures in 7 days before `needsSignInHelp` answers true. A run is `stepUpAfter` more failures. Default 2. */
  helpAfterRuns?: number
  /** Days a help request is kept when nobody ticks Handled first. Default 90. */
  retentionDays?: number
  /**
   * Required with `scopeField`: which sites' help requests this manager sees. Return `'all'`, or a list of site ids.
   * Anything else, an empty list or a thrown error included, shows nothing. Asked only after `access.manage` said yes.
   */
  sites?: (args: { req: PayloadRequest }) => ID[] | 'all' | Promise<ID[] | 'all'>
}

/**
 * What a rate limit is counting. `help`, `helpEmail` and `helpSite` count sign-in help requests, per network address,
 * per typed address and for the whole site. `staffNotice` counts notices to staff, for the whole site.
 */
export type LimitKind = 'address' | 'email' | 'site' | 'verify' | 'help' | 'helpEmail' | 'helpSite' | 'staffNotice'
/** Returns true to allow. Throwing, or anything else, refuses (fail closed). */
export type RateLimit = (kind: LimitKind, key: string, req: Req) => boolean | Promise<boolean>

export type PageColors = { background?: string; text?: string; accent?: string; muted?: string }

export type SignupPluginOptions = {
  /** Colors the plugin's own pages only. Color Theory's `pageColors(theme)` fits this option. */
  pageTheme?: { light?: PageColors; dark?: PageColors }
  /** The auth collection accounts are made in. Default: `config.admin.user`, else `users`. */
  users?: string
  /** Slugs. Defaults: `signup-requests`, `signup-settings` (a global), `signup-attempts`, and with `signInHelp`, `sign-in-failures` and `sign-in-help`. */
  slugs?: { requests?: string; settings?: string; attempts?: string; signInFailures?: string; signInHelp?: string }
  /** The request's details: plain Payload fields, validated by Payload and shown to staff. Email and password are built in.
   * None can be `unique`: the site won't start. */
  fields?: Field[]
  /** Run at submit, in order. A refusal stops the request; a check that throws refuses it (fail closed). */
  checks?: Check[]
  /** Run when the person confirms, in order, before the account is made. Optional; see `ConfirmCheck`. */
  confirmChecks?: ConfirmCheck[]
  /** Map a request's details onto the new user. Default: copies `name` when there is one. */
  toUser?: (data: Record<string, unknown>) => Record<string, unknown>
  /**
   * On approval (or verification in open mode), inside the same transaction: give roles, memberships. Throw to refuse.
   * It runs before the account is activated, so a refusal leaves the account unable to sign in. `user` is the account
   * as it will be, with `signupStatus: 'active'`.
   */
  onApprove?: (args: { user: Record<string, unknown>; request: Record<string, unknown>; scope: ID | null; req: Req; payload: Payload }) => void | Promise<void>
  /**
   * Where to send the person after they confirm: a same-site relative path such as `/welcome`, read after the confirm
   * has committed and automatic approval has run, so `status` is final. Anything else (a throw, `null`, an absolute
   * URL, `//host`) is ignored and the plugin's own page is shown. `user` is the account as Payload reads it, without
   * its password hash.
   */
  afterConfirm?: (args: { user: Record<string, unknown>; status: 'pending' | 'active'; req: PayloadRequest; payload: Payload }) => string | null | undefined | Promise<string | null | undefined>
  /**
   * Hold an address: only exactly `false` lets it through. A held address gets the usual answer and nothing is saved or
   * sent; at confirm, its link answers like an expired one. `true`, any other answer, a throw or a rejection holds it.
   * `scope` is the request's site with `scopeField`, else null.
   */
  holdAddress?: (email: string, args: { scope: ID | null; req: PayloadRequest; payload: Payload }) => boolean | Promise<boolean>
  /**
   * Approve a confirmed request without staff, in approval mode. Asked once the person has confirmed, with the waiting
   * request and its account, and only when no check flagged the request. Only an answer of exactly `true` approves,
   * through the same save staff make (`onApprove`, the approved email, the decision time), with nobody recorded as
   * having decided. Anything else, a thrown error included, leaves the request waiting for staff. Keep it to reading.
   *
   * It isn't given the request's `userData`, so a check that marks a minor only through `userData` doesn't stop it.
   * Have such a check also return a `flag` (a flagged request is never put to `autoApprove`), or look at the account
   * itself inside the rule.
   */
  autoApprove?: (args: { request: Record<string, unknown>; user: Record<string, unknown>; req: PayloadRequest; payload: Payload }) => boolean | Promise<boolean>
  /**
   * Tell staff when something is left for them: a confirmed request that wasn't approved automatically, or a new
   * sign-in help request. A list of addresses gets the `staffNotice` email; a function is called with the notice. A
   * request approved automatically, or in open mode, sends staff nothing. A notice that fails is logged and changes nothing.
   */
  notifyStaff?: string[] | ((notice: StaffNotice & { req: PayloadRequest; payload: Payload }) => void | Promise<void>)
  /**
   * Sign-in help. Off unless set. Records failed sign-ins by typed address (a keyed hash only), answers whether a try
   * needs a step-up check and whether to offer help, and takes help requests for managers to handle. `true` uses the defaults.
   */
  signInHelp?: boolean | SignInHelpOptions
  /** Email bodies. Plain-text defaults otherwise. */
  emails?: Partial<Emails>
  /** Where links point. `verifyURL` gets the token; defaults use `serverURL`. */
  urls?: { verify?: (token: string) => string; signIn?: string; resetPassword?: string }
  /** The site's rate limiter. Default: a built-in one that stores hashed keys only. Yours must hold its limit when tries arrive at once. */
  rateLimit?: RateLimit
  /**
   * Built-in limiter's limits per hour. Defaults: 5 per address, 3 per email, 200 site-wide, 20 verify attempts per
   * address, for sign-in help requests 5 per address (`help`), 3 per typed address (`helpEmail`) and 20 site-wide
   * (`helpSite`), and 30 staff notices site-wide (`staffNotice`).
   */
  limits?: Partial<Record<LimitKind, number>>
  /**
   * The person's network address, for the per-address rate limits. Default: none, because a forwarded header can say
   * anything unless the host's own proxy sets it. Without an address, the per-address limits are skipped and the
   * site-wide ones still apply. Give a function you trust for your hosting, such as `addressFromProxyHeaders` behind
   * a proxy that overwrites `x-real-ip` (Vercel does).
   */
  clientAddress?: (req: Req) => string | null
  /**
   * Start without database transactions. Default false: the plugin refuses to start when the database has none, because
   * approving, declining and confirming each write more than one document. Set it only if you accept that a failure
   * part-way can leave a request and its account out of step. The account is still activated last, and set back to
   * waiting if that fails.
   */
  allowWithoutTransactions?: boolean
  /** A human check, such as Turnstile. Returns true for a person; false or throwing refuses. */
  verifyHuman?: (args: { token: string | undefined; address: string | null; req: Req }) => boolean | Promise<boolean>
  /**
   * Who decides requests and changes the mode. Required: the plugin won't start without it, so a site can't leave the
   * queue open to every signed-in member by accident. Only an answer of exactly `true`, for a signed-in user, counts;
   * anything else, a query (`Where`) or a thrown error included, is a no. Typed as Payload's `Access` so existing rules fit.
   */
  access: { manage: Access }
  /** A field that separates sites, such as `tenant`. The request takes its value from `scopeFor`. */
  scopeField?: string
  /** Which site a request belongs to (with `scopeField`). Return null to refuse. */
  scopeFor?: (req: Req) => ID | null | Promise<ID | null>
  /** Days a decided, abandoned or unverified request is kept. Default 90. */
  retentionDays?: number
  /**
   * Which of your fields the confirm page shows, by name, so the person can see it's their request. Default: none,
   * only the email. Someone who mistypes their address sends the link to a stranger's inbox, so show only what's
   * safe for a stranger to read. Hidden fields and fields with their own read access are never shown.
   */
  confirmShows?: string[]
  /** Hours a confirmation link works: a whole number from 1 to 168. Default 48. */
  linkHours?: number
  /** Deprecated: use `linkHours`. Same check; if both are given they must match. */
  verifyHours?: number
  /** Minimum password length. Default 10. */
  minPasswordLength?: number
  /** Overrides the admin setting when set, as a hard lock. Default: `process.env.SIGNUP_MODE`. */
  forceMode?: SignupMode | null
  /** Admin group. Default 'Sign-up'. */
  adminGroup?: string
  /**
   * How long a sign-up request takes to be answered, in milliseconds, whatever happened to it, so the time doesn't
   * tell whether an address has an account or a request. Counted from after the site's checks. A whole number from
   * 500 to 10000. Default 2000.
   */
  answerAfterMs?: number
  /**
   * Keeps a serverless host running until the work that outlives the answer (sending the email) is done: Vercel's
   * `waitUntil`, or Next's `after`. It's called once for each request that gets past the address and site limits and
   * the checks, with a promise that never rejects. Not needed on a server that stays running.
   */
  waitUntil?: (work: Promise<unknown>) => void
}

export type ResolvedSignup = Required<Pick<SignupPluginOptions, 'retentionDays' | 'linkHours' | 'minPasswordLength' | 'adminGroup'>> & {
  users: string
  requests: string
  settings: string
  attempts: string
  failures: string
  help: string
  /** Null when sign-in help is off. */
  signInHelp: (Required<Omit<SignInHelpOptions, 'sites'>> & Pick<SignInHelpOptions, 'sites'>) | null
  autoApprove?: SignupPluginOptions['autoApprove']
  notifyStaff?: SignupPluginOptions['notifyStaff']
  fields: Field[]
  checks: Check[]
  confirmChecks: ConfirmCheck[]
  toUser: NonNullable<SignupPluginOptions['toUser']>
  onApprove?: SignupPluginOptions['onApprove']
  afterConfirm?: SignupPluginOptions['afterConfirm']
  holdAddress?: SignupPluginOptions['holdAddress']
  emails: Emails
  urls: SignupPluginOptions['urls']
  rateLimit?: RateLimit
  limits: Record<LimitKind, number>
  clientAddress: NonNullable<SignupPluginOptions['clientAddress']>
  allowWithoutTransactions: boolean
  verifyHuman?: SignupPluginOptions['verifyHuman']
  manage: Access
  scopeField?: string
  scopeFor?: SignupPluginOptions['scopeFor']
  forceMode: SignupMode | null
  confirmShows: string[]
  answerAfterMs: number
  waitUntil?: SignupPluginOptions['waitUntil']
}
