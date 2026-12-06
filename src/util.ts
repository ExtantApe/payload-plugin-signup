import { createHash, randomBytes } from 'node:crypto'

import { APIError, createLocalReq, type CollectionSlug, type Payload, type PayloadRequest } from 'payload'

import type { ID, Req, ResolvedSignup } from './types.js'

/** A refusal the person sees, with a code for the site to branch on. */
export class SignupError extends APIError<{ code: string; errors?: unknown[] }> {
  code: string
  /** `Set-Cookie` values from the site's checks, for the response that carries this refusal. */
  setCookies?: string[]
  constructor(code: string, message: string, status = 400, errors?: unknown[]) {
    super(message, status, { code, ...(errors ? { errors } : {}) }, true)
    this.code = code
  }
}

export const signupOf = (payload: Payload): ResolvedSignup => {
  const o = payload.config.custom?.signup as ResolvedSignup | undefined
  if (!o) throw new Error('Sign-up: the plugin is not configured on this site.')
  return o
}

/**
 * Where a collection's config asks the database to keep a field unique, by path. A block can hold itself, so each block
 * is read once (`seen`). One used in several places is named at the first.
 */
function uniqueIn(payload: Payload, fields: unknown[], at = '', seen = new Set<unknown>()): string[] {
  return (fields as Record<string, any>[]).flatMap((field) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const path = field.name ? `${at}${field.name}` : at.slice(0, -1)
    const under = path ? `${path}.` : ''
    // A block is written out in place, or named from the config's own list.
    const blocks = ((field.blockReferences ?? field.blocks ?? []) as unknown[]).map((b) => (typeof b === 'string' ? (payload.blocks as Record<string, unknown> | undefined)?.[b] : b) as { slug: string; fields: unknown[] })
    return [
      ...(field.unique ? [path] : []),
      ...uniqueIn(payload, field.fields ?? [], under, seen),
      ...((field.tabs ?? []) as { name?: string; fields: unknown[] }[]).flatMap((tab) => uniqueIn(payload, tab.fields, tab.name ? `${under}${tab.name}.` : under, seen)),
      ...blocks.flatMap((block) => {
        if (seen.has(block)) return []
        seen.add(block)
        return uniqueIn(payload, block.fields, `${under}${block.slug}.`, seen)
      }),
    ]
  })
}

/** MongoDB's code for listing the indexes of a collection that doesn't exist. */
const NO_COLLECTION = 26

type Index = { name?: string; unique?: unknown; prepareUnique?: unknown; clustered?: unknown }
type Indexed = { indexes: (options: { readPreference: 'primary' }) => Promise<Index[]> }

/**
 * The indexes MongoDB itself keeps unique on a collection, or is being told to (`prepareUnique` already turns new
 * duplicates away), apart from the one on `_id`. An index stays in the database after its setting leaves the config.
 * Read from the primary each time, with no cache, so one just added counts at once. It runs outside any transaction,
 * where MongoDB doesn't allow it. A collection that doesn't exist yet has none. If the list can't be read, this throws.
 * Other adapters aren't read.
 */
async function uniqueInDatabase(payload: Payload, slug: string): Promise<string[]> {
  if (payload.db.name !== 'mongoose') return []
  let indexes: Index[]
  try {
    const model = (payload.db as unknown as { collections: Record<string, { collection: Indexed }> }).collections[slug]!
    indexes = await model.collection.indexes({ readPreference: 'primary' })
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === NO_COLLECTION) return []
    throw new Error(`Sign-up: couldn't read the indexes of "${slug}", so it can't tell whether the database keeps anything there unique. Check the database connection, and that its user may run \`listIndexes\`.`, { cause: error })
  }
  return indexes.filter((index) => index.name !== '_id_' && !index.clustered && (index.unique || index.prepareUnique)).map((index) => `index "${index.name}"`)
}

/**
 * Nothing on sign-up requests may be unique, whoever added it. A request is saved for some addresses only, so a value
 * the database holds just once would let a later request show which. Reads the config, then on MongoDB the indexes the
 * database has. Throws, naming what it found.
 */
export async function refuseUnique(payload: Payload): Promise<void> {
  const { requests } = signupOf(payload)
  const config = payload.collections[requests as CollectionSlug]!.config
  const refusal = (found: string) => new Error(`Sign-up: nothing on "${requests}" can be unique, because it would show which addresses have accounts. ${found}`)
  const configured = [...uniqueIn(payload, config.fields), ...(config.indexes ?? []).filter((index) => index.unique).map((index) => `index on ${index.fields.join(' + ')}`)]
  if (configured.length) throw refusal(`Found: ${configured.join(', ')}. Remove \`unique\`, and drop its index from the database.`)
  const indexed = await uniqueInDatabase(payload, requests)
  if (indexed.length) throw refusal(`Found in the database: ${indexed.join(', ')}. Drop each one there: removing \`unique\` from the config can leave its index behind.`)
}

/** The error names a log line may repeat: JavaScript's, Payload's, the database layers' and this plugin's. */
const SAFE_NAMES = new Set(
  [
    'Error TypeError RangeError ReferenceError SyntaxError URIError EvalError AggregateError AbortError TimeoutError',
    'APIError AuthenticationError Forbidden NotFound QueryError ValidationError SignupError',
    'MongoError MongoServerError MongoNetworkError MongoNetworkTimeoutError MongoServerSelectionError MongoTransactionError MongoBulkWriteError MongoWriteConcernError MongoRuntimeError',
    'MongooseError MongooseServerSelectionError CastError DocumentNotFoundError VersionError StrictModeError BSONError',
    'DatabaseError DrizzleError DrizzleQueryError LibsqlError FetchError',
  ].join(' ').split(' '),
)
/** The codes it may repeat: the network's, mail libraries', SQLite's and MongoDB's. */
const SAFE_CODES = new Set<unknown>([
  ...[
    'ECONNREFUSED ECONNRESET ECONNABORTED ETIMEDOUT ENOTFOUND EAI_AGAIN EPIPE EHOSTUNREACH ENETUNREACH EADDRINUSE ENOENT EACCES EPERM EMFILE',
    'EAUTH ECONNECTION EENVELOPE EMESSAGE ESOCKET ETLS EDNS EPROTOCOL ESTREAM ECONFIG ENOAUTH EOAUTH2',
    'SQLITE_BUSY SQLITE_LOCKED SQLITE_ERROR SQLITE_CONSTRAINT SQLITE_CONSTRAINT_UNIQUE SQLITE_READONLY SQLITE_FULL SQLITE_IOERR',
    'UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_SOCKET',
  ].join(' ').split(' '),
  2, 6, 7, 13, 18, 50, 89, 91, 112, 121, 189, 244, 251, 262, 10107, 11000, 11001, 11600, 11602, 13435,
])

/**
 * What a log line may say about an error: its name and a code, such as `ECONNREFUSED` or `11000`. Never its message,
 * stack or other properties, which can quote an email address, a name or what someone typed. A name or code can be
 * made from those too, so only listed ones are repeated. An unlisted name is logged as `Error` with no code, and an
 * unlisted code is left out.
 */
export function safeError(error: unknown): { name: string; code?: string | number } {
  const read = (key: 'name' | 'code'): unknown => {
    try {
      return (error as Record<string, unknown> | null | undefined)?.[key]
    } catch {
      return undefined
    }
  }
  const name = read('name')
  if (typeof name !== 'string' || !SAFE_NAMES.has(name)) return { name: 'Error' }
  const code = read('code')
  return { name, ...(SAFE_CODES.has(code) ? { code: code as string | number } : {}) }
}

/** Wait until `performance.now()` reaches `time`. A timer can fire a little early, so it checks again. */
export async function waitUntilTime(time: number): Promise<void> {
  for (let left = time - performance.now(); left > 0; left = time - performance.now()) await new Promise((resolve) => setTimeout(resolve, Math.ceil(left)))
}

export const normalizeEmail = (email: unknown) => (typeof email === 'string' ? email.trim().toLowerCase() : '')
export const validEmail = (email: string) => email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)

/** A random token for a link, and the hash that's stored instead of it. */
export const newToken = () => randomBytes(32).toString('base64url')
export const hashToken = (secret: string, token: string) => createHash('sha256').update(`${secret}:signup:${token}`).digest('hex')
/** Keys for rate limits are stored hashed, never as raw addresses or emails. */
export const hashKey = (secret: string, kind: string, key: string) => createHash('sha256').update(`${secret}:signup-limit:${kind}:${key}`).digest('hex')

/** Where a document opens in the admin. */
export const adminURL = (payload: Payload, slug: string, id: ID) => `${(payload.config.serverURL || '').replace(/\/$/, '')}${payload.config.routes.admin}/collections/${slug}/${encodeURIComponent(String(id))}`

export const idOf = (v: unknown): ID | null => {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'object') return ((v as { id?: ID }).id ?? null) as ID | null
  return v as ID
}

/**
 * A client address read from proxy headers: `x-real-ip` when present, else the last `x-forwarded-for` entry, which is
 * the one a single trusted proxy appended. Earlier entries come from the visitor and can say anything. Use it as
 * `clientAddress` only behind a proxy that sets or overwrites these headers on every request (Vercel does for
 * `x-real-ip`). Without such a proxy, a visitor can send any value, and per-address limits count nothing real.
 */
export const addressFromProxyHeaders = (req: Req): string | null => {
  const h = req.headers
  const real = h?.get?.('x-real-ip')?.trim()
  if (real) return real
  return h?.get?.('x-forwarded-for')?.split(',').at(-1)?.trim() || null
}

/**
 * A same-site relative path, or null. One to 2048 characters, starting with a single `/` that isn't followed by `/` or
 * `\`, with no backslash, control character or space anywhere, and still on the same origin once parsed. Returns the
 * normalized path, query and fragment, which is what gets sent.
 */
export function localPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2048) return null
  if (value[0] !== '/' || value[1] === '/' || value[1] === '\\') return null
  if (/[\\\x00-\x20\x7f]/.test(value)) return null
  try {
    const url = new URL(value, 'http://site.invalid')
    if (url.origin !== 'http://site.invalid') return null
    const out = `${url.pathname}${url.search}${url.hash}`
    // A normalized path that now starts with `//` would be read as another host.
    return out.startsWith('/') && !out.startsWith('//') ? out : null
  } catch {
    return null
  }
}

/**
 * The visitor's locale for a request, only when it is one the site lists: Payload's `req.locale` with localization on,
 * else, without localization, `req.i18n.language` among `i18n.supportedLanguages`. Anything else is null, never what was typed.
 */
export function localeOf(payload: Payload, req: Req): string | null {
  const loc = payload.config.localization
  if (loc) {
    // With localization on, only its locales count: an unlisted one is null, not the admin language.
    const codes = loc.locales.map((l) => (typeof l === 'string' ? l : l.code))
    return typeof req.locale === 'string' && codes.includes(req.locale) ? req.locale : null
  }
  const language = (req as { i18n?: { language?: unknown } }).i18n?.language
  const supported = Object.keys((payload.config.i18n?.supportedLanguages ?? {}) as Record<string, unknown>)
  return typeof language === 'string' && supported.includes(language) ? language : null
}

/** The default client address: none. Headers are read only when the host says how, with `clientAddress`. */
export const noClientAddress = (): string | null => null

/** Run `fn` in a transaction, or inside the caller's when `req` already has one. */
export async function transaction<T>(payload: Payload, req: Req | undefined, fn: (req: Req) => Promise<T>): Promise<T> {
  // Copies of req share one context object, so work queued inside (emails) is seen outside.
  if (req) req.context ??= {}
  const base = { ...(req ?? {}), headers: req?.headers, payload } as Req
  if (base.transactionID) return fn(base)
  // The copy gets a data loader of its own. Payload's loader writes its batch's transaction id onto the request it was
  // made for, so a loader shared with the caller's request would leave this transaction's id on the caller's request.
  delete (base as { payloadDataLoader?: unknown }).payloadDataLoader
  const id = (await payload.db.beginTransaction?.()) ?? undefined
  const r = { ...base, transactionID: id } as Req
  try {
    const out = await fn(r)
    if (id) await payload.db.commitTransaction(id)
    return out
  } catch (error) {
    if (id) await payload.db.rollbackTransaction(id).catch(() => undefined)
    throw error
  }
}

export const isWriteConflict = (error: unknown) => {
  const e = error as { code?: unknown; hasErrorLabel?: (label: string) => boolean } | null | undefined
  return e?.code === 112 || e?.hasErrorLabel?.('TransientTransactionError') === true
}

/**
 * Run a transaction again when the database turned it away because another one was writing the same document. `run`
 * must be a whole transaction of its own, so a failed try has saved nothing. It gives up after ten tries.
 */
export async function retryWriteConflict<T>(run: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await run()
    } catch (error) {
      if (tries >= 10 || !isWriteConflict(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(10 * tries, 50)))
    }
  }
}

/** The request Payload operations want, from a partial one. The copy keeps `headers`, a getter a spread would drop. */
export const asReq = (payload: Payload, req: Req) => {
  const copy = { ...req, headers: req.headers, payload } as PayloadRequest
  // Not the original's data loader: it would write its transaction id onto the original (see `transaction`).
  delete (copy as { payloadDataLoader?: unknown }).payloadDataLoader
  return copy
}

/**
 * The request itself, never a copy: a spread drops the getters of the request Payload made (`headers` among them),
 * so checks and limits would see no headers and no client address. A request Payload made is used as it is. A
 * partial one (a site calling `submitSignup` from its own code) is completed in place by Payload's `createLocalReq`.
 */
export async function requestFor(payload: Payload, req: Req = {}): Promise<PayloadRequest> {
  if (req.payload && req.payloadAPI && req.headers) return req as PayloadRequest
  return createLocalReq({ req }, payload)
}

/**
 * The `Set-Cookie` values a check returned. Only printable ASCII (space to `~`), as RFC 6265's cookie syntax allows:
 * anything else (a line break, a control character, any character past `~`) is a broken check, and refuses before
 * anything is stored or emailed, rather than failing later when the header is set.
 */
export function cookiesOf(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || !value.every((c) => typeof c === 'string' && /^[\x20-\x7e]+$/.test(c)))
    throw new Error('Sign-up: a check returned setCookies that are not a list of printable ASCII strings.')
  return [...value]
}

/**
 * Run a check with a response-header list of its own, so it can't add headers to Sign-up's response through
 * `req.responseHeaders` (Payload's router sends that list). Cookies go through `setCookies`, which are checked.
 * The request's own list (an auth strategy's refreshed cookie, say) is put back as it was.
 */
export async function withOwnResponseHeaders<T>(req: PayloadRequest, fn: () => T | Promise<T>): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(req, 'responseHeaders')
  const own = req.responseHeaders
  req.responseHeaders = new Headers()
  try {
    return await fn()
  } finally {
    if (had) req.responseHeaders = own
    else delete req.responseHeaders
  }
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
/** Plain paragraphs as both text and simple HTML. */
export const plainEmail = (subject: string, paragraphs: string[]) => ({
  subject,
  text: paragraphs.join('\n\n'),
  html: paragraphs.map((p) => `<p>${escape(p).replace(/(https?:\/\/\S+)/g, '<a href="$1">$1</a>')}</p>`).join('\n'),
})
