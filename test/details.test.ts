import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, ValidationError, type Config, type Field, type Payload, type Plugin } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { signupPlugin, submitSignup } from '../src/index.js'
import { addressFromProxyHeaders } from '../src/index.js'
import { signupEndpoints } from '../src/endpoints.js'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const REQUESTS = 'signup-requests' as never
let mongo: MongoMemoryReplSet
/** `main` has transactions; `plain` is the same site with them turned off. */
let main: Payload
let plain: Payload
const mail: string[] = []
const kinds: string[] = []
/** What the site's own hooks on a saved request saw. */
const changed: string[] = []

/** A host's own hook on a saved request. Asked to by the name, it refuses, naming the field the name gives. */
const refusingHook = ({ data }: { data: Doc }) => {
  const path = /^refuse (\S+)$/.exec(String(data.details?.name))?.[1]
  if (path) throw new ValidationError({ errors: [{ path, message: 'made-up host rule' }] })
  return data
}

type Extra = { fields?: Field[]; plugins?: Plugin[]; disableOnInit?: boolean; database?: string }

async function site(key: string, transactions: boolean, extra: Extra = {}) {
  const payload = await getPayload({
    key: key,
    disableOnInit: extra.disableOnInit,
    config: await buildConfig({
      secret: 'details-test-secret',
      telemetry: false,
      serverURL: 'https://site.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(extra.database ?? key), ensureIndexes: true, ...(transactions ? {} : { transactionOptions: false }) }),
      email: (() => ({ name: 'test', defaultFromAddress: 'site@example.com', defaultFromName: 'Test', sendEmail: async (m: Doc) => void mail.push(String(m.to)) })) as never,
      collections: [{ slug: 'users', auth: true, fields: [] }, { slug: 'things', fields: [] }],
      admin: { user: 'users' },
      plugins: [
        signupPlugin({
          answerAfterMs: 500,
          allowWithoutTransactions: !transactions,
          // Every request in these tests counts per address, so the order of the limits can be checked.
          clientAddress: (r) => addressFromProxyHeaders(r) ?? '192.0.2.1',
          forceMode: 'approval',
          access: { manage: () => false },
          rateLimit: (kind, k) => {
            kinds.push(kind)
            return !(kind === 'email' && k.startsWith('limited'))
          },
          checks: [() => ({ setCookies: ['asked=1; Path=/'] })],
          fields: [
            { name: 'name', type: 'text', required: true },
            { name: 'age', type: 'number' },
            { name: 'agree', type: 'checkbox' },
            { name: 'pick', type: 'select', options: ['a', 'b'] },
            { name: 'thing', type: 'relationship', relationTo: 'things' },
            { name: 'either', type: 'relationship', relationTo: ['things', 'users'] },
            { name: 'many', type: 'text', hasMany: true },
            { name: 'at', type: 'point' },
            { name: 'extra', type: 'json' },
            { name: 'legacy', type: 'text' },
            ...(extra.fields ?? []),
          ],
        }),
        (config) => {
          for (const c of config.collections ?? [])
            if (c.slug === 'signup-requests') c.hooks = { ...c.hooks, beforeChange: [...(c.hooks?.beforeChange ?? []), refusingHook], afterChange: [...(c.hooks?.afterChange ?? []), ({ doc }) => void changed.push(String((doc as Doc).email))] }
          return config
        },
        ...(extra.plugins ?? []),
      ],
    }),
  })
  const models = Object.values<Doc>((payload.db as unknown as { collections: Record<string, Doc> }).collections)
  for (const m of models) await m.createCollection().catch(() => undefined)
  for (const m of models) await m.ensureIndexes()
  return payload
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  main = await site('details', true)
  plain = await site('details-plain', false)
}, 180_000)

afterAll(async () => {
  await main?.destroy()
  await plain?.destroy()
  await mongo?.stop()
})

const STATES = ['new', 'existing account', 'waiting account', 'unverified request', 'declined within retention', 'past the email limit'] as const
type State = (typeof STATES)[number]
let n = 0

/** An address in the given state. */
async function address(payload: Payload, state: State): Promise<string> {
  const email = `${state === 'past the email limit' ? 'limited' : 'person'}${n++}@example.com`
  const account = (signupStatus: string) => payload.create({ collection: 'users', data: { email, password: 'a long enough password', signupStatus } as never })
  if (state === 'existing account') await account('active')
  if (state === 'waiting account') await account('pending')
  if (state === 'unverified request') await submitSignup(payload, { email, details: { name: 'First', age: 30 } })
  if (state === 'declined within retention') await payload.create({ collection: REQUESTS, data: { email, status: 'declined', details: { name: 'First' }, decidedAt: new Date().toISOString() } as never })
  return email
}

/** The MongoDB collection that holds sign-up requests. */
const requestsCollectionOf = (payload: Payload) => (payload.db as unknown as { collections: Record<string, Doc> }).collections['signup-requests']!.collection as Doc

/** A unique index the config doesn't list, as one left over from an earlier config would be. Returns how to drop it. */
async function leftBehind(payload: Payload) {
  await requestsCollectionOf(payload).createIndex({ 'details.legacy': 1 }, { name: 'left_behind', unique: true, partialFilterExpression: { 'details.legacy': { $type: 'string' } } })
  return () => requestsCollectionOf(payload).dropIndex('left_behind') as Promise<unknown>
}

const requestsFor = async (payload: Payload, email: string) => (await payload.find({ collection: REQUESTS, where: { email: { equals: email } }, pagination: false })).docs as Doc[]

/** Run `fn` and note the database calls, limit checks, log lines and emails it made. */
async function watched<T>(payload: Payload, fn: () => Promise<T>) {
  const work: string[] = []
  const logs: string[] = []
  const spies = [
    ...(['find', 'findOne', 'count', 'create', 'updateOne', 'deleteOne', 'deleteMany', 'beginTransaction', 'commitTransaction', 'rollbackTransaction'] as const).map((method) => {
      const real = (payload.db as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!
      return vi.spyOn(payload.db as never, method as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
        work.push(`${method} ${(args[0] as Doc | undefined)?.collection ?? ''}`.trim())
        return real.apply(payload.db, args) as never
      } as never)
    }),
    ...(['info', 'warn', 'error'] as const).map((level) => vi.spyOn(payload.logger, level).mockImplementation(((entry: unknown) => void logs.push(`${level} ${JSON.stringify(entry)}`)) as never)),
  ]
  kinds.length = 0
  mail.length = 0
  changed.length = 0
  try {
    const result = await fn()
    // Anything queued for after the answer has had time to happen.
    await new Promise((resolve) => setTimeout(resolve, 100))
    return { result, work, logs, kinds: [...kinds], mail: [...mail], changed: [...changed] }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

const ENTRIES = {
  submitSignup: (payload: Payload, email: string, details: unknown) =>
    submitSignup(payload, { email, details }).then(
      (result) => ({ status: 202, body: result as unknown, cookies: result.setCookies }),
      (e: Doc) => ({ status: e.status as number, body: { name: e.name, code: e.data?.code, message: e.message, errors: e.data?.errors } as unknown, cookies: e.setCookies as string[] | undefined }),
    ),
  endpoint: async (payload: Payload, email: string, details: unknown) => {
    const req = await createLocalReq({ req: { headers: new Headers({ 'content-type': 'application/json' }) } as never }, payload)
    req.json = async () => ({ email, details })
    const res = (await signupEndpoints.find((e) => e.path === '/signup/request')!.handler(req)) as Response
    return { status: res.status, body: (await res.json()) as unknown, cookies: res.headers.getSetCookie() }
  },
}

/** Details that can't be accepted. The first group fails Payload's field checks; the second only the database layer. */
const FIELD_INVALID: [string, unknown][] = [
  ['nothing at all', undefined],
  ['a required field left out', { age: 40 }],
  ['a choice that is not offered', { name: 'Sam', pick: 'z' }],
  ['words for a checkbox', { name: 'Sam', agree: 'maybe' }],
]
const CAST_INVALID: [string, unknown][] = [
  ['an object for text', { name: { a: 1 } }],
  ['a list for text', { name: ['a'] }],
  ['words for a number', { name: 'Sam', age: 'abc' }],
  ['objects in a list of text', { name: 'Sam', many: [{ a: 1 }] }],
  ['words for a place', { name: 'Sam', at: ['a', 'b'] }],
  ['a relationship that is not an ID', { name: 'Sam', thing: 'zzz' }],
]
/** These only fail when written, so they're covered where there are transactions. */
const WRITE_INVALID: [string, unknown][] = [
  ['a two-kind relationship that is not an ID', { name: 'Sam', either: { relationTo: 'things', value: 'zzz' } }],
  ['a key the database cannot encode', { name: 'Sam', extra: { 'a\u0000b': 1 } }],
]

describe.each(Object.keys(ENTRIES) as (keyof typeof ENTRIES)[])('details that cannot be accepted, through %s', (entry) => {
  it.each([...FIELD_INVALID, ...CAST_INVALID, ...WRITE_INVALID])('%s: the same refusal and the same work for every address state', async (_label, details) => {
    const seen: Partial<Record<State, unknown>> = {}
    for (const state of STATES) {
      const email = await address(main, state)
      const before = await requestsFor(main, email)
      const { result, ...done } = await watched(main, () => ENTRIES[entry](main, email, structuredClone(details)))
      expect(await requestsFor(main, email), state).toEqual(before)
      seen[state] = { result, ...done }
    }
    for (const state of STATES) expect(seen[state], state).toEqual(seen.new)
    const first = seen.new as Doc
    expect(first.result.status).toBe(400)
    expect(JSON.stringify(first.result.body)).toContain('"details"')
    expect(first.result.cookies).toEqual(['asked=1; Path=/'])
    // What only the database layer refuses gets as far as the rolled-back write. The rest stops before it.
    const reachesWrite = ![...FIELD_INVALID].some(([label]) => label === _label)
    expect(first.work.includes('create signup-requests')).toBe(reachesWrite)
    expect(first.work.includes('commitTransaction')).toBe(false)
    expect(first.logs).toEqual([])
    expect(first.mail).toEqual([])
    expect(first.changed).toEqual([])
    // The email limit, which is per address, isn't reached, and no lookup is made for the address.
    expect(first.kinds).toEqual(['site', 'address'])
    expect(first.work.filter((w: string) => !/^(beginTransaction|rollbackTransaction|create signup-requests)$/.test(w) && !w.endsWith('signup-settings') && w !== 'findGlobal' && w !== 'findOne')).toEqual([])
  }, 60_000)

  it('an address Payload would not save is refused the same way for a new address and one past the limit', async () => {
    const answers = []
    for (const email of [`new..${n++}@example.com`, `limited..${n++}@example.com`]) {
      const { result, logs, kinds: asked } = await watched(main, () => ENTRIES[entry](main, email, { name: 'Sam' }))
      expect(result.status).toBe(400)
      expect(JSON.stringify(result.body)).toContain('"email"')
      answers.push({ result, logs, asked })
    }
    expect(answers[1]).toEqual(answers[0])
  })

  it.each([
    ['a number for text', { name: 5 }],
    ['true for text', { name: true }],
    ['words for a checkbox that mean yes', { name: 'Sam', agree: 'true' }],
    ['digits for a number', { name: 'Sam', age: '41' }],
    ['any JSON', { name: 'Sam', extra: { $where: 1, 'a.b': [{ c: null }] } }],
    ['an extra key', { name: 'Sam', unknown: { a: 1 } }],
  ])('%s is still taken in every state', async (_label, details) => {
    for (const state of STATES) {
      const email = await address(main, state)
      expect((await ENTRIES[entry](main, email, structuredClone(details))).status, state).toBe(202)
    }
  }, 60_000)
})

/** Codes the database keeps unique, as a site might set them up. */
const UNIQUE_CODES: Field[] = [
  { name: 'code', type: 'text', unique: true, index: true },
  { name: 'code2', type: 'text', unique: true, index: true },
]

describe('nothing on a request can be unique', () => {
  it('two requests in a row answer the same for every address state, even on a site started without onInit', async () => {
    const unique = await site('details-unique', true, { fields: UNIQUE_CODES, disableOnInit: true })
    try {
      const held = `second-${n++}`
      await unique.create({ collection: REQUESTS, data: { email: `holder${n++}@example.com`, status: 'unverified', details: { name: 'Holder', code2: held } } as never })
      for (const entry of Object.keys(ENTRIES) as (keyof typeof ENTRIES)[]) {
        const seen: unknown[] = []
        const saved: [string, Doc[], Doc[]][] = []
        for (const state of STATES) {
          // Set up directly, so the states don't depend on what sign-up does with this config.
          const email = await address(unique, state === 'unverified request' ? 'new' : state)
          if (state === 'unverified request') await unique.create({ collection: REQUESTS, data: { email, status: 'unverified', details: { name: 'First' } } as never })
          const before = await requestsFor(unique, email)
          const first = `first-${n++}`
          const answers = []
          for (const codes of [{ code: first }, { code: first, code2: held }])
            answers.push(await ENTRIES[entry](unique, email, { name: 'Sam', ...codes }).catch((e: Error) => ({ status: 500, body: e.message })))
          saved.push([state, before, await requestsFor(unique, email)])
          seen.push(answers)
        }
        for (const [i, answers] of seen.entries()) expect(answers, `${entry}, ${STATES[i]}`).toEqual(seen[0])
        for (const [state, before, after] of saved) expect(after, `${entry}, ${state}`).toEqual(before)
      }
    } finally {
      await unique.destroy()
    }
  }, 120_000)

  it('stops the site from starting', async () => {
    let started: Payload | undefined
    const keep: Plugin = (c: Config) => ({ ...c, onInit: async (p) => ((started = p), void (await c.onInit?.(p))) })
    try {
      await expect(site('details-refused', true, { fields: UNIQUE_CODES, plugins: [keep] })).rejects.toThrow(/can be unique.*Found: details\.code, details\.code2\./)
    } finally {
      await started?.destroy()
    }
  }, 60_000)

  const one: Field = { name: 'code', type: 'text', unique: true }
  const later = (change: (c: Doc) => Doc): Plugin => (config) => ({ ...config, collections: config.collections!.map((c) => (c.slug === 'signup-requests' ? (change(c) as never) : c)) })
  const own = (fields: Field[]) => ({ fields })
  it.each<[string, string, { fields?: Field[]; plugins?: Plugin[]; blocks?: never }]>([
    ['a field', 'details.code', own([one])],
    ['a field in a group', 'details.more.code', own([{ name: 'more', type: 'group', fields: [one] }])],
    ['a field in a row', 'details.code', own([{ type: 'row', fields: [one] }])],
    ['a field in a list', 'details.list.code', own([{ name: 'list', type: 'array', fields: [one] }])],
    ['a field in a named tab', 'details.page.code', own([{ type: 'tabs', tabs: [{ name: 'page', fields: [one] }] }])],
    ['a field in an unnamed tab', 'details.code', own([{ type: 'tabs', tabs: [{ label: 'Page', fields: [one] }] }])],
    ['a field in a block', 'details.parts.part.code', own([{ name: 'parts', type: 'blocks', blocks: [{ slug: 'part', fields: [one] }] }])],
    ['a field a later plugin adds beside details', 'code', { plugins: [later((c) => ({ ...c, fields: [...c.fields, one] }))] }],
    ['a compound index', 'index on email + status', { plugins: [later((c) => ({ ...c, indexes: [{ unique: true, fields: ['email', 'status'] }] }))] }],
  ])('refuses %s', async (_label, found, { fields = [], plugins = [] }) => {
    // The config alone: nothing connects to a database.
    const config = await buildConfig({
      secret: 'details-test-secret',
      telemetry: false,
      db: mongooseAdapter({ url: mongo.getUri('never-connected') }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      admin: { user: 'users' },
      plugins: [signupPlugin({ access: { manage: () => false }, fields }), ...plugins],
    })
    const requests = config.collections.find((c) => c.slug === 'signup-requests')!
    await expect(config.onInit!({ config, blocks: {}, collections: { 'signup-requests': { config: requests } } } as never)).rejects.toThrow(`Found: ${found}.`)
  })

  // Payload takes a cycle only through blocks named from the config's list: written out in place, `buildConfig` overflows.
  it.each<[string, string[], string]>([
    ['itself', ['node'], 'details.tree.node.code'],
    ['another that holds it', ['node', 'leaf'], 'details.tree.node.kids.leaf.code'],
  ])('reads a block that holds %s once', async (_label, slugs, found) => {
    for (const unique of [true, false]) {
      const kids = (name: string, slug: string): Doc => ({ name, type: 'blocks', blocks: [], blockReferences: [slug] })
      // Each block holds the next, and the last holds the first. The last has the code.
      const blocks = slugs.map((slug, i): Doc => ({ slug, fields: [...(i === slugs.length - 1 ? [{ name: 'code', type: 'text', unique }] : []), kids('kids', slugs[(i + 1) % slugs.length]!)] }))
      const config = await buildConfig({
        secret: 'details-test-secret',
        telemetry: false,
        db: mongooseAdapter({ url: mongo.getUri('never-connected') }),
        collections: [{ slug: 'users', auth: true, fields: [] }],
        admin: { user: 'users' },
        blocks: blocks as never,
        plugins: [signupPlugin({ access: { manage: () => false }, allowWithoutTransactions: true, fields: [kids('tree', 'node') as Field] })],
      })
      const requests = config.collections.find((c) => c.slug === 'signup-requests')!
      const named = Object.fromEntries((config.blocks ?? []).map((b) => [b.slug, b]))
      // No database here: an adapter that isn't MongoDB, so only the config is read.
      const started = config.onInit!({ config, blocks: named, db: { name: 'sqlite' }, collections: { 'signup-requests': { config: requests } } } as never)
      if (unique) await expect(started).rejects.toThrow(`Found: ${found}.`)
      else await expect(started).resolves.toBeUndefined()
    }
  })

  it('on an adapter whose indexes aren’t read, a request that meets an index in the check gets the same 503 for every address, before it is looked up', async () => {
    const held = `held-${n++}`
    await main.create({ collection: REQUESTS, data: { email: `holder${n++}@example.com`, status: 'unverified', details: { name: 'Holder', legacy: held } } as never })
    const emails: [State, string][] = []
    for (const state of STATES) emails.push([state, await address(main, state)])
    const drop = await leftBehind(main)
    const was = main.db.name
    try {
      // Standing in for an SQL adapter: only the name the check goes by changes.
      main.db.name = 'sqlite'
      const seen = []
      for (const [state, email] of emails) {
        const before = await requestsFor(main, email)
        const { result, logs, mail: sent, kinds: asked } = await watched(main, () => ENTRIES.endpoint(main, email, { name: 'Sam', legacy: held }))
        expect(await requestsFor(main, email), state).toEqual(before)
        expect(logs.join('\n'), state).toContain('Drop that index')
        expect(logs.join('\n'), state).not.toContain(held)
        seen.push({ result, logs, sent, asked })
      }
      expect(seen[0]!.result.status).toBe(503)
      expect(seen[0]!.sent).toEqual([])
      for (const other of seen) expect(other).toEqual(seen[0])
    } finally {
      main.db.name = was
      await drop()
    }
  }, 60_000)
})

describe('an index only the database has', () => {
  it.each(Object.keys(ENTRIES) as (keyof typeof ENTRIES)[])('through %s, is read only for a request the human check and the limits let through', async (entry) => {
    const emails: [State, string][] = []
    for (const state of STATES) emails.push([state, await address(main, state)])
    const o = main.config.custom!.signup as Doc
    const { verifyHuman, rateLimit } = o
    const broken = () => {
      throw new Error('made up')
    }
    /** Allows all but one kind of limit. */
    const full = (kind: string) => (asked: string) => (kinds.push(asked), asked !== kind)
    const turnedAway: [string, Doc, number][] = [
      ['a failed human check', { verifyHuman: () => false }, 400],
      ['a broken human check', { verifyHuman: broken }, 400],
      ['the site limit', { rateLimit: full('site') }, 429],
      ['the address limit', { rateLimit: full('address') }, 429],
      ['a broken limiter', { rateLimit: broken }, 429],
    ]
    const drop = await leftBehind(main)
    const read = vi.spyOn(requestsCollectionOf(main), 'indexes')
    try {
      for (const [label, override, status] of turnedAway) {
        Object.assign(o, { verifyHuman, rateLimit }, override)
        const { result, work, logs } = await watched(main, () => ENTRIES[entry](main, emails[0]![1], { name: 'Sam' }))
        expect(result.status, label).toBe(status)
        expect(read, label).not.toHaveBeenCalled()
        expect(work, label).toEqual([])
        expect(logs.join('\n'), label).not.toContain('every sign-up request is refused')
      }

      Object.assign(o, { verifyHuman: () => true, rateLimit })
      const seen = []
      for (const [state, email] of emails) {
        read.mockClear()
        const before = await requestsFor(main, email)
        const done = await watched(main, () => ENTRIES[entry](main, email, { name: 'Sam' }))
        expect(read, state).toHaveBeenCalledTimes(1)
        expect(await requestsFor(main, email), state).toEqual(before)
        seen.push(done)
      }
      for (const [i, one] of seen.entries()) expect(one, STATES[i]).toEqual(seen[0])
      expect(seen[0]!.result.status).toBe(entry === 'endpoint' ? 500 : undefined)
      if (entry === 'submitSignup') expect(JSON.stringify(seen[0]!.result.body)).toContain('Found in the database: index')
      expect(seen[0]!.kinds).toEqual(['site', 'address'])
      expect(seen[0]!.work).toEqual([])
      expect(seen[0]!.mail).toEqual([])
      expect(seen[0]!.logs.join('\n')).toContain('every sign-up request is refused')
    } finally {
      Object.assign(o, { verifyHuman, rateLimit })
      read.mockRestore()
      await drop()
    }
  }, 60_000)

  it.each(['with', 'without'] as const)('%s transactions, two requests in a row answer the same for every address state, and nothing is looked up or written', async (transactions) => {
    const payload = transactions === 'with' ? main : plain
    for (const entry of Object.keys(ENTRIES) as (keyof typeof ENTRIES)[]) {
      const emails: [State, string][] = []
      for (const state of STATES) emails.push([state, await address(payload, state)])
      const drop = await leftBehind(payload)
      try {
        const seen = []
        for (const [state, email] of emails) {
          const value = `carried-${n++}`
          const other = `other${n++}@example.com`
          const before = await requestsFor(payload, email)
          const { result, ...done } = await watched(payload, async () => {
            const answers = []
            for (const to of [email, other]) answers.push(await ENTRIES[entry](payload, to, { name: 'Sam', legacy: value }))
            return answers
          })
          expect(await requestsFor(payload, email), state).toEqual(before)
          expect(await requestsFor(payload, other), state).toEqual([])
          expect(done.logs.join('\n'), state).not.toContain(value)
          seen.push({ result, ...done })
        }
        for (const [i, one] of seen.entries()) expect(one, `${entry}, ${STATES[i]}`).toEqual(seen[0])
        expect(seen[0]!.result[1]).toEqual(seen[0]!.result[0])
        expect(seen[0]!.result[0]!.status).toBe(entry === 'endpoint' ? 500 : undefined)
        if (entry === 'submitSignup') expect(JSON.stringify(seen[0]!.result[0]!.body)).toContain('Found in the database: index')
        expect(seen[0]!.work).toEqual([])
        // Each of the two requests is counted by the site and address limits. The email limit isn't reached.
        expect(seen[0]!.kinds).toEqual(['site', 'address', 'site', 'address'])
        expect(seen[0]!.mail).toEqual([])
        expect(seen[0]!.logs.join('\n')).toContain('every sign-up request is refused')
      } finally {
        await drop()
      }
    }
  }, 120_000)

  it.each<[string, Record<string, 1 | -1>, Doc]>([
    ['on two fields', { email: 1, status: -1 }, { unique: true }],
    ['with a collation', { 'details.legacy': 1 }, { unique: true, collation: { locale: 'en', strength: 2 } }],
    ['that is hidden from queries', { 'details.legacy': 1 }, { unique: true }],
    ['being made unique (`prepareUnique`)', { 'details.legacy': 1 }, {}],
  ])('refuses a unique index %s, and takes requests again once it is dropped', async (label, keys, options) => {
    const payload = await site(`details-kind-${n++}`, true)
    try {
      const collection = requestsCollectionOf(payload)
      await collection.createIndex(keys, { name: 'left_behind', ...options })
      const modify = (index: Doc) => (payload.db as unknown as Doc).connection.db.command({ collMod: collection.collectionName, index: { name: 'left_behind', ...index } })
      if (label.includes('hidden')) await modify({ hidden: true })
      if (label.includes('prepareUnique')) await modify({ prepareUnique: true })
      const email = `kind${n++}@example.com`
      await expect(submitSignup(payload, { email, details: { name: 'Sam' } })).rejects.toThrow('Found in the database: index "left_behind".')
      expect(await requestsFor(payload, email)).toEqual([])
      // Read afresh each time: no restart is needed, and an index added later counts at once.
      await collection.dropIndex('left_behind')
      await expect(submitSignup(payload, { email, details: { name: 'Sam' } })).resolves.toMatchObject({ ok: true })
      await collection.createIndex(keys, { name: 'added_later', unique: true })
      await expect(submitSignup(payload, { email, details: { name: 'Sam' } })).rejects.toThrow('index "added_later"')
    } finally {
      await payload.destroy()
    }
  }, 60_000)

  it('stops the site from starting, and the plugin’s own indexes don’t', async () => {
    const key = `details-restart-${n++}`
    let started: Payload | undefined
    const keep: Plugin = (c: Config) => ({ ...c, onInit: async (p) => ((started = p), void (await c.onInit?.(p))) })
    const first = await site(key, true)
    const own = await requestsCollectionOf(first).indexes()
    expect(own.map((i: Doc) => i.name)).toEqual(expect.arrayContaining(['_id_', 'email_1', 'status_1', 'tokenHash_1']))
    expect(own.filter((i: Doc) => i.unique)).toEqual([])
    await first.destroy()
    // A restart on the same data, with Payload's and the plugin's indexes in place.
    const again = await site(`${key}-2`, true, { database: key })
    try {
      await requestsCollectionOf(again).createIndex({ 'details.legacy': 1 }, { name: 'left_behind', unique: true, sparse: true })
      await expect(site(`${key}-3`, true, { database: key, plugins: [keep] })).rejects.toThrow('nothing on "signup-requests" can be unique, because it would show which addresses have accounts. Found in the database: index "left_behind". Drop')
    } finally {
      await started?.destroy()
      await again.destroy()
    }
  }, 120_000)

  it('a collection that isn’t there yet is fine', async () => {
    const payload = await site(`details-absent-${n++}`, true)
    try {
      await requestsCollectionOf(payload).drop()
      await expect(requestsCollectionOf(payload).indexes()).rejects.toMatchObject({ code: 26 })
      await expect(payload.config.onInit!(payload)).resolves.toBeUndefined()
      await expect(submitSignup(payload, { email: `absent${n++}@example.com`, details: { name: 'Sam' } })).resolves.toMatchObject({ ok: true })
    } finally {
      await payload.destroy()
    }
  }, 60_000)

  it('indexes that can’t be read refuse every address the same way, and stop the site from starting', async () => {
    const emails: [State, string][] = []
    for (const state of STATES) emails.push([state, await address(main, state)])
    const spy = vi.spyOn(requestsCollectionOf(main), 'indexes').mockRejectedValue(Object.assign(new Error('not authorized, made up'), { name: 'MongoServerError', code: 13 }) as never)
    try {
      const seen = []
      for (const [state, email] of emails) {
        const before = await requestsFor(main, email)
        const done = await watched(main, () => ENTRIES.endpoint(main, email, { name: 'Sam' }))
        expect(await requestsFor(main, email), state).toEqual(before)
        seen.push(done)
      }
      for (const [i, one] of seen.entries()) expect(one, STATES[i]).toEqual(seen[0])
      expect(seen[0]!.result.status).toBe(500)
      expect(seen[0]!.work).toEqual([])
      expect(seen[0]!.mail).toEqual([])
      await expect(main.config.onInit!(main)).rejects.toThrow('couldn\'t read the indexes of "signup-requests"')
    } finally {
      spy.mockRestore()
    }
  }, 60_000)

  it('on MongoDB, a missing model refuses too', async () => {
    const models = (main.db as unknown as { collections: Record<string, unknown> }).collections
    const was = models['signup-requests']
    delete models['signup-requests']
    try {
      await expect(main.config.onInit!(main)).rejects.toThrow('couldn\'t read the indexes')
    } finally {
      models['signup-requests'] = was
    }
  })
})

describe('the check itself', () => {
  it.each(['details.name', 'details.legacy'])('a host hook that refuses, naming %s, fails the same way whether or not another request holds the value', async (path) => {
    const held = `held-${n++}`
    await submitSignup(main, { email: await address(main, 'new'), details: { name: 'Holder', legacy: held } })
    const seen = []
    for (const legacy of [`free-${n++}`, held]) {
      const email = await address(main, 'new')
      const { result, logs } = await watched(main, () => ENTRIES.submitSignup(main, email, { name: `refuse ${path}`, legacy }))
      expect(await requestsFor(main, email)).toEqual([])
      seen.push({ result, logs })
    }
    expect(seen[0]!.result.body).toMatchObject({ name: 'ValidationError', errors: [{ path, message: 'made-up host rule' }] })
    expect(seen[1]).toEqual(seen[0])
  })

  it('a `ValidationError` from the save is thrown', async () => {
    const email = await address(main, 'new')
    const real = main.db.create
    const spy = vi.spyOn(main.db, 'create').mockImplementation(((args: Doc) =>
      args.data?.email === email ? Promise.reject(new ValidationError({ errors: [{ path: 'details.code', message: 'made-up' }] })) : real.call(main.db, args as never)) as never)
    try {
      await expect(submitSignup(main, { email, details: { name: 'Sam' } })).rejects.toBeInstanceOf(ValidationError)
    } finally {
      spy.mockRestore()
    }
  })

  it.each([
    ['mongoose', 1],
    ['sqlite', 0],
  ])('inside a caller\'s transaction on the %s adapter, begins %i of its own and leaves the caller\'s work alone', async (adapter, own) => {
    const email = await address(main, 'new')
    const was = main.db.name
    const mine = (await main.db.beginTransaction!()) as string
    const earlier = `earlier${n++}@example.com`
    await main.create({ collection: REQUESTS, data: { email: earlier, status: 'declined', details: { name: 'Earlier' } } as never, req: { transactionID: mine } })
    const begin = vi.spyOn(main.db, 'beginTransaction')
    const commit = vi.spyOn(main.db, 'commitTransaction')
    const rollback = vi.spyOn(main.db, 'rollbackTransaction')
    try {
      // Standing in for an SQL adapter: only the name the check goes by changes.
      main.db.name = adapter
      await expect(submitSignup(main, { email, details: { name: 'Sam' } }, { transactionID: mine })).resolves.toMatchObject({ ok: true })
      expect(begin).toHaveBeenCalledTimes(own)
      expect(commit).not.toHaveBeenCalled()
      expect(rollback.mock.calls.map((c) => c[0])).not.toContain(mine)
    } finally {
      main.db.name = was
      for (const spy of [begin, commit, rollback]) spy.mockRestore()
      await main.db.commitTransaction(mine)
    }
    for (const kept of [earlier, email]) expect(await requestsFor(main, kept), kept).toHaveLength(1)
  })


  it('saves nothing, and runs none of the hooks on a saved request', async () => {
    const email = await address(main, 'new')
    const { changed: seen } = await watched(main, () => submitSignup(main, { email, details: { name: 'Sam' } }))
    expect(seen).toEqual([email])
    expect((await main.count({ collection: REQUESTS, where: { email: { like: 'check-' } } })).totalDocs).toBe(0)
    expect((await requestsFor(main, email)).map((r) => r.details.name)).toEqual(['Sam'])
  })

  it.each([...FIELD_INVALID, ...CAST_INVALID])('without transactions, %s is refused the same way for every address state, and nothing is written', async (_label, details) => {
    const seen = []
    for (const state of STATES) {
      const email = await address(plain, state)
      const { result, logs, kinds: asked, work } = await watched(plain, () => ENTRIES.endpoint(plain, email, structuredClone(details)))
      expect(work.filter((w) => w.startsWith('create') || w.startsWith('update')), state).toEqual([])
      seen.push({ result, logs, asked })
    }
    expect(seen[0]!.result.status).toBe(400)
    for (const other of seen) expect(other).toEqual(seen[0])
  }, 60_000)
})

describe('requests for one address at the same moment', () => {
  it.each(['new', 'existing account', 'waiting account', 'unverified request', 'declined within retention'] as const)('%s: every one gets the same answer', async (state) => {
    for (let round = 0; round < 5; round++) {
      const email = await address(main, state)
      const answers = await Promise.all(Array.from({ length: 6 }, () => ENTRIES.endpoint(main, email, { name: 'Sam' })))
      expect(answers.map((a) => a.status), `round ${round}`).toEqual(Array(6).fill(202))
      for (const a of answers) expect(a.body).toEqual(answers[0]!.body)
      if (state === 'unverified request') expect((await requestsFor(main, email)).map((r) => r.status)).toEqual(['unverified'])
      if (state === 'declined within retention') expect((await requestsFor(main, email)).map((r) => r.status)).toEqual(['declined'])
      if (state === 'existing account' || state === 'waiting account') expect(await requestsFor(main, email)).toEqual([])
    }
  }, 60_000)

  it('inside a caller\'s own transaction, a collision is left to the caller', async () => {
    const email = await address(main, 'unverified request')
    const other = (await main.db.beginTransaction!()) as string
    const [open] = await requestsFor(main, email)
    await main.update({ collection: REQUESTS, id: open!.id, data: { flag: 'held' } as never, req: { transactionID: other }, context: { signupInternal: true } })
    const mine = (await main.db.beginTransaction!()) as string
    const begin = vi.spyOn(main.db, 'beginTransaction')
    try {
      await expect(submitSignup(main, { email, details: { name: 'Sam' } }, { transactionID: mine })).rejects.toMatchObject({ code: 112 })
      // Only the check's own transaction was begun: the save wasn't run again.
      expect(begin).toHaveBeenCalledTimes(1)
    } finally {
      begin.mockRestore()
      await main.db.rollbackTransaction(other)
      await main.db.rollbackTransaction(mine)
    }
  })
})
