import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Config, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { droppedHelpCount, HELP_RECEIVED, needsSignInHelp, needsStepUp, pruneSignupRequests, recordSignInFailure, requestSignInHelp, signupPlugin, type StaffNotice } from '../src/index.js'
import { addressFromProxyHeaders } from '../src/index.js'

// Sign-in help: failed sign-ins by typed address, the step-up and help answers, and help requests for managers.
// Made-up people at example.com and two made-up sites, on a throwaway in-memory database.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let mongo: MongoMemoryReplSet
const mail: { to: string; subject: string; text: string }[] = []
const notices: (StaffNotice & Doc)[] = []
const PW = 'correct horse battery'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** When set, what `access.manage` and `signInHelp.sites` answer in place of the site's rules. */
let manageAnswer: (() => unknown) | null = null
let sitesAnswer: (() => unknown) | null = null
let everywhere: Doc
let atA: Doc
let atB: Doc
let member: Doc

let n = 0
const fresh = () => `typed${++n}@example.com`
let net = 0
/** A request on a site from a network address of its own, so one test's tries don't count against another's. */
const on = (site: string | null, address = `198.51.100.${++net}`) => ({ headers: new Headers({ 'x-forwarded-for': address, ...(site ? { 'x-site': site } : {}) }) }) as Partial<PayloadRequest>
const as = (u: Doc | null) => ({ overrideAccess: false, user: u ? ({ ...u, collection: 'users' } as never) : undefined })
const failures = async () => (await payload.find({ collection: 'sign-in-failures' as never, pagination: false, depth: 0, overrideAccess: true })).docs as Doc[]
const helps = async (email?: string) => (await payload.find({ collection: 'sign-in-help' as never, where: email ? { email: { equals: email } } : {}, pagination: false, depth: 0, overrideAccess: true })).docs as Doc[]
const clear = async () => {
  for (const slug of ['sign-in-failures', 'sign-in-help', 'signup-attempts']) await payload.delete({ collection: slug as never, where: {}, overrideAccess: true })
}
/** `count` failures for an address, a minute apart, ending `ago` before now. */
const fail = async (email: string, count: number, ago = 0) => {
  let last = { help: false }
  for (let i = count - 1; i >= 0; i--) last = await recordSignInFailure(payload, email, new Date(Date.now() - ago - i * MINUTE))
  return last
}
const restLogin = (email: unknown, password = 'wrong password here') =>
  handleEndpoints({ config: payload.config, request: new Request('http://localhost/api/users/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) }) })
const help = (email: string, site: string | null = 'site-a', message?: unknown, address?: string) => requestSignInHelp(payload, { email, message }, on(site, address))

/** The made-up site's rule: `*` in a manager's sites means every site. */
const sitesOf = (user: Doc | null) => (user?.sites?.includes('*') ? 'all' : user?.sites)

/** Gives the requests collection the site field, as a multi-site plugin would. */
const siteField = (config: Config): Config => ({
  ...config,
  collections: (config.collections ?? []).map((c) => (c.slug === 'signup-requests' ? { ...c, fields: [...c.fields, { name: 'site', type: 'text' as const, index: true }] } : c)),
})

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://site.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('signup-help'), ensureIndexes: true }),
      email: (() => ({
        name: 'test',
        defaultFromAddress: 'noreply@example.com',
        defaultFromName: 'Test',
        sendEmail: async (m: { to: string; subject: string; text: string }) => void mail.push({ to: m.to, subject: m.subject, text: m.text }),
      })) as never,
      // Payload's own lock is switched off, as a site that wants no locks does. It is the site's setting, not the plugin's.
      collections: [{ slug: 'users', auth: { maxLoginAttempts: 0 }, access: { read: () => true }, fields: [{ name: 'name', type: 'text' }, { name: 'role', type: 'text' }, { name: 'sites', type: 'text', hasMany: true }] }],
      admin: { user: 'users' },
      plugins: [
        signupPlugin({
          clientAddress: addressFromProxyHeaders,
          answerAfterMs: 500,
          access: { manage: (({ req: r }: { req: PayloadRequest }) => (manageAnswer ? manageAnswer() : (r.user as Doc | null)?.role === 'staff')) as never },
          scopeField: 'site',
          scopeFor: (r) => {
            const site = r.headers?.get('x-site') ?? null
            if (site === 'throw') throw new Error('made-up site lookup failure')
            return site
          },
          signInHelp: { sites: (({ req: r }: { req: PayloadRequest }) => (sitesAnswer ? sitesAnswer() : sitesOf(r.user as Doc | null))) as never },
          notifyStaff: (notice) => void notices.push(notice),
        }),
        siteField,
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  const make = (email: string, role: string, sites: unknown) => payload.create({ collection: 'users', data: { email, password: PW, name: 'Made Up', role, sites } as never, overrideAccess: true }) as Promise<Doc>
  everywhere = await make('everywhere@example.com', 'staff', ['*'])
  atA = await make('site-a-staff@example.com', 'staff', ['site-a'])
  atB = await make('site-b-staff@example.com', 'staff', ['site-b'])
  member = await make('member@example.com', 'member', ['*'])
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

beforeEach(async () => {
  vi.restoreAllMocks()
  manageAnswer = null
  sitesAnswer = null
  mail.length = 0
  notices.length = 0
  await clear()
})

describe('failed sign-ins through Payload\'s own login', () => {
  it('records a wrong password and an address nobody has the same way, and stores only a keyed hash, the kind and the time', async () => {
    const nobody = fresh()
    expect((await restLogin('member@example.com')).status).toBe(401)
    expect((await restLogin(nobody)).status).toBe(401)
    const stored = await failures()
    expect(stored).toHaveLength(2)
    for (const row of stored) {
      expect(Object.keys(row).sort()).toEqual(['at', 'id', 'keyHash', 'kind'])
      expect(row.kind).toBe('failure')
      expect(row.keyHash).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(stored[0]!.keyHash).not.toBe(stored[1]!.keyHash)
    const raw = JSON.stringify(await (payload.db as unknown as { collections: Record<string, { collection: { find: (q: object) => { toArray: () => Promise<unknown[]> } } }> }).collections['sign-in-failures']!.collection.find({}).toArray())
    expect(raw).not.toContain('member')
    expect(raw).not.toContain(nobody.split('@')[0])
    expect(raw).not.toContain('example.com')
  })

  it('answers the same for both, in words and status', async () => {
    const [has, none] = [await restLogin('member@example.com'), await restLogin(fresh())]
    expect(await has.json()).toEqual(await none.json())
    expect(has.status).toBe(none.status)
  })

  it('treats capitals and spaces around the address as the same address', async () => {
    const email = fresh()
    await restLogin(email)
    await restLogin(`  ${email.toUpperCase()} `)
    const stored = await failures()
    expect(stored).toHaveLength(2)
    expect(stored[0]!.keyHash).toBe(stored[1]!.keyHash)
  })

  it('records nothing for a sign-in that worked, a waiting account with the right password, or a try with no address', async () => {
    expect((await restLogin('member@example.com', PW)).status).toBe(200)
    const waiting = (await payload.create({ collection: 'users', data: { email: fresh(), password: PW } as never, overrideAccess: true })) as Doc
    await (payload.db as unknown as { collections: Record<string, { updateOne: (q: object, u: object) => Promise<unknown> }> }).collections.users!.updateOne({ email: waiting.email }, { $set: { signupStatus: 'pending' } })
    expect((await restLogin(waiting.email, PW)).status).toBe(403)
    await restLogin(undefined)
    await restLogin(42)
    expect(await failures()).toEqual([])
  })

  it('keeps the sign-in answer when the failure can\'t be recorded', async () => {
    const real = payload.create.bind(payload)
    vi.spyOn(payload, 'create').mockImplementation(((args: Doc) => (args.collection === 'sign-in-failures' ? Promise.reject(new Error('made-up outage')) : real(args as never))) as never)
    expect((await restLogin('member@example.com')).status).toBe(401)
    vi.restoreAllMocks()
    expect(await failures()).toEqual([])
  })

  it('locks nothing itself: with Payload\'s own lock off, the right password still works after many failures', async () => {
    for (let i = 0; i < 8; i++) await restLogin('member@example.com')
    expect(await needsStepUp(payload, 'member@example.com')).toBe('yes')
    expect((await restLogin('member@example.com', PW)).status).toBe(200)
  })
})

describe('needsStepUp', () => {
  it('answers yes after 3 failures in the last hour, for any address, and only reads', async () => {
    const email = fresh()
    expect(await needsStepUp(payload, email)).toBe('no')
    await fail(email, 2)
    expect(await needsStepUp(payload, email)).toBe('no')
    await fail(email, 1)
    const before = await failures()
    expect(await needsStepUp(payload, email)).toBe('yes')
    expect(await needsStepUp(payload, `  ${email.toUpperCase()}`)).toBe('yes')
    expect(await needsStepUp(payload, fresh())).toBe('no')
    expect(await failures()).toEqual(before)
  })

  it('stops counting failures more than an hour old', async () => {
    const email = fresh()
    await fail(email, 3, 61 * MINUTE)
    expect(await needsStepUp(payload, email)).toBe('no')
    expect(await needsStepUp(payload, email, new Date(Date.now() - 50 * MINUTE))).toBe('yes')
  })

  it('answers unknown when the record can\'t be read, or when sign-in help is off', async () => {
    const email = fresh()
    vi.spyOn(payload, 'count').mockRejectedValue(new Error('made-up outage'))
    expect(await needsStepUp(payload, email)).toBe('unknown')
    vi.restoreAllMocks()
    const options = payload.config.custom!.signup as Doc
    const was = options.signInHelp
    options.signInHelp = null
    try {
      expect(await needsStepUp(payload, email)).toBe('unknown')
      expect(await needsSignInHelp(payload, email)).toBe(false)
      await expect(recordSignInFailure(payload, email)).rejects.toThrow(/sign-in help is off/)
      await expect(requestSignInHelp(payload, { email }, on('site-a'))).rejects.toThrow()
    } finally {
      options.signInHelp = was
    }
  })

  it('answers no for nothing typed', async () => {
    for (const nothing of ['', '   ', undefined, null, 42, {}]) expect(await needsStepUp(payload, nothing)).toBe('no')
    expect(await recordSignInFailure(payload, '')).toEqual({ help: false })
    expect(await failures()).toEqual([])
  })
})

describe('needsSignInHelp', () => {
  it('answers true after 2 runs of 3 failures in 7 days, the same for an address with an account and one without', async () => {
    const none = fresh()
    for (const email of ['member@example.com', none]) {
      expect((await fail(email, 5, 10 * MINUTE)).help).toBe(false)
      expect(await needsSignInHelp(payload, email)).toBe(false)
      expect((await fail(email, 1)).help).toBe(true)
      expect(await needsSignInHelp(payload, email)).toBe(true)
    }
    const kinds = (await failures()).map((f) => f.kind)
    expect([kinds.filter((k) => k === 'failure').length, kinds.filter((k) => k === 'run').length]).toEqual([12, 4])
  })

  it('forgets runs after 7 days, and answers false when the record can\'t be read', async () => {
    const email = fresh()
    await fail(email, 6, 7 * DAY + 10 * MINUTE)
    expect(await needsSignInHelp(payload, email)).toBe(false)
    expect(await needsSignInHelp(payload, email, new Date(Date.now() - 7 * DAY))).toBe(true)
    await fail(email, 6)
    vi.spyOn(payload, 'count').mockRejectedValue(new Error('made-up outage'))
    expect(await needsSignInHelp(payload, email)).toBe(false)
  })
})

describe('a help request', () => {
  it('is stored only for an address that would be offered help; any other address gets the same answer and nothing stored', async () => {
    const [offered, other] = [fresh(), fresh()]
    await fail(offered, 6)
    await fail(other, 5)
    const answers = [await help(offered, 'site-a', '  I changed phones and can\'t get in.  '), await help(other, 'site-a', 'Same words'), await help('member@example.com'), await help(fresh())]
    for (const answer of answers) expect(answer).toEqual({ ok: true, message: HELP_RECEIVED })
    const stored = await helps()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ email: offered, message: 'I changed phones and can\'t get in.', site: 'site-a', handled: false })
  })

  it('never looks up accounts: an address with one and an address without are stored and answered alike', async () => {
    const none = fresh()
    await fail('member@example.com', 6)
    await fail(none, 6)
    const db = payload.db as unknown as Record<string, (...args: Doc[]) => unknown>
    const reads = ['find', 'findOne', 'count', 'queryDrafts', 'findDistinct'].filter((name) => typeof db[name] === 'function').map((name) => vi.spyOn(db, name))
    const answers = [await help('member@example.com'), await help(none)]
    const touched = reads.flatMap((spy) => spy.mock.calls.map((call) => (call[0] as Doc | undefined)?.collection))
    vi.restoreAllMocks()
    expect(answers[0]).toEqual(answers[1])
    expect(touched.length).toBeGreaterThan(0)
    expect(touched).not.toContain('users')
    const stored = await helps()
    expect(stored.map((h) => h.email).sort()).toEqual(['member@example.com', none].sort())
    expect(Object.keys(stored[0]!).sort()).toEqual(Object.keys(stored[1]!).sort())
  })

  it('tells staff about a stored request, and nothing about one that wasn\'t stored', async () => {
    const offered = fresh()
    await fail(offered, 6)
    await help(fresh())
    expect(notices).toEqual([])
    await help(offered)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ about: 'signInHelp', help: { email: offered, site: 'site-a' } })
    expect(notices[0]!.url).toBe(`https://site.example.com/admin/collections/sign-in-help/${(await helps(offered))[0]!.id}`)
  })

  it('cuts a long message to 1000 characters and ignores one that isn\'t text', async () => {
    const [long, odd] = [fresh(), fresh()]
    await fail(long, 6)
    await fail(odd, 6)
    await help(long, 'site-a', 'x'.repeat(1500))
    await help(odd, 'site-a', { $ne: null })
    expect((await helps(long))[0]!.message).toHaveLength(1000)
    expect((await helps(odd))[0]!.message ?? null).toBeNull()
  })

  it('refuses an address that isn\'t one, with the same refusal whatever was typed', async () => {
    for (const bad of ['', 'not an address', 'a@b', undefined, 42, { $ne: null }]) await expect(requestSignInHelp(payload, { email: bad }, on('site-a'))).rejects.toMatchObject({ code: 'email', status: 400 })
    expect(await helps()).toEqual([])
  })

  it('refuses when the site can\'t be told (no site, or the lookup throws), and stores nothing', async () => {
    const email = fresh()
    await fail(email, 6)
    for (const site of [null, 'throw']) await expect(help(email, site)).rejects.toMatchObject({ code: 'unavailable', status: 503 })
    expect(await helps()).toEqual([])
  })

  it('refuses when the record can\'t be read, in place of a thanks nobody will act on (fail closed)', async () => {
    const email = fresh()
    await fail(email, 6)
    const real = payload.count.bind(payload)
    vi.spyOn(payload, 'count').mockImplementation(((args: Doc) => (args.collection === 'sign-in-failures' ? Promise.reject(new Error('made-up outage')) : real(args as never))) as never)
    await expect(help(email)).rejects.toMatchObject({ code: 'unavailable', status: 503 })
    vi.restoreAllMocks()
    expect(await helps()).toEqual([])
  })

  it('limits requests per network address (5 an hour), whatever addresses are typed', async () => {
    for (let i = 0; i < 5; i++) expect(await help(fresh(), 'site-a', undefined, '203.0.113.50')).toMatchObject({ ok: true })
    await expect(help(fresh(), 'site-a', undefined, '203.0.113.50')).rejects.toMatchObject({ code: 'busy', status: 429 })
    expect(await help(fresh(), 'site-a', undefined, '203.0.113.51')).toMatchObject({ ok: true })
  })

  it('limits requests per typed address (3 an hour), from any network, the same for an address with an account', async () => {
    const none = fresh()
    await fail(none, 6)
    for (const email of [none, 'member@example.com']) {
      for (let i = 0; i < 3; i++) expect(await help(email)).toMatchObject({ ok: true })
      await expect(help(email)).rejects.toMatchObject({ code: 'busy', status: 429 })
    }
    expect(await helps(none)).toHaveLength(3)
  })

  it('stores no more than the site-wide cap (helpSite) in an hour, from any network and for any typed address, and answers past it as usual', async () => {
    const o = payload.config.custom!.signup as Doc
    o.limits.helpSite = 3
    try {
      const offered = [fresh(), fresh(), fresh(), fresh()]
      for (const email of offered) await fail(email, 6)
      for (let i = 0; i < 4; i++) expect(await help(offered[i]!, 'site-a', undefined, `203.0.113.${70 + i}`)).toEqual({ ok: true, message: HELP_RECEIVED })
      expect((await helps()).map((h) => h.email).sort()).toEqual(offered.slice(0, 3).sort())
    } finally {
      o.limits.helpSite = 20
    }
  })

  it('with no known client address, counts no shared per-address bucket, so one visitor can\'t close the form for everyone', async () => {
    const o = payload.config.custom!.signup as Doc
    const was = o.clientAddress
    o.clientAddress = () => null
    try {
      for (let i = 0; i < 7; i++) expect(await help(fresh())).toMatchObject({ ok: true })
    } finally {
      o.clientAddress = was
    }
    const kinds = ((await payload.find({ collection: 'signup-attempts' as never, pagination: false, depth: 0, overrideAccess: true })).docs as Doc[]).map((d) => d.kind)
    expect(kinds).not.toContain('help')
    // None of these addresses would be offered help, so none is counted against the site-wide cap.
    expect(kinds.filter((k) => k === 'helpSite')).toHaveLength(0)
  })

  it('counts toward the site-wide cap (helpSite) only requests that would be stored', async () => {
    const o = payload.config.custom!.signup as Doc
    o.limits.helpSite = 2
    try {
      // Refused by the per-address limit, the per-email limit or the offered check: none of these use up the cap.
      for (let i = 0; i < 5; i++) await help(fresh(), 'site-a', undefined, '203.0.113.90')
      await expect(help(fresh(), 'site-a', undefined, '203.0.113.90')).rejects.toMatchObject({ code: 'busy', status: 429 })
      const repeat = fresh()
      for (let i = 0; i < 3; i++) await help(repeat)
      await expect(help(repeat)).rejects.toMatchObject({ code: 'busy', status: 429 })
      const kinds = ((await payload.find({ collection: 'signup-attempts' as never, pagination: false, depth: 0, overrideAccess: true })).docs as Doc[]).map((d) => d.kind)
      expect(kinds.filter((k) => k === 'helpSite')).toHaveLength(0)
      // Stored requests still reach the cap, and the next one gets the usual answer and isn't stored.
      const [one, two, three] = [fresh(), fresh(), fresh()]
      for (const email of [one, two, three]) await fail(email, 6)
      for (const email of [one, two, three]) expect(await help(email)).toEqual({ ok: true, message: HELP_RECEIVED })
      expect((await helps()).map((h) => h.email).sort()).toEqual([one, two].sort())
    } finally {
      o.limits.helpSite = 20
    }
  })

  describe('what a caller sees never depends on whether a request was stored', () => {
    let lane = 0
    /** A help request over HTTP from a network address of its own. */
    const post = (email: string) =>
      handleEndpoints({
        config: payload.config,
        request: new Request('http://localhost/api/signup/sign-in-help', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${++lane % 250}`, 'x-site': 'site-a' },
          body: JSON.stringify({ email, message: 'Made-up message.' }),
        }),
      })
    /** Everything a caller can see of an answer: status, body and headers (less the date), and whether it came on time. */
    const seen = async (pending: Promise<Response>) => {
      const start = performance.now()
      const res = await pending
      const ms = performance.now() - start
      return { status: res.status, body: await res.text(), headers: [...res.headers.entries()].filter(([k]) => k !== 'date').sort(), onTime: ms >= 490 && ms < 1500 }
    }
    const usual = { status: 202, body: JSON.stringify({ ok: true, message: HELP_RECEIVED }), onTime: true }
    const capped = async <T,>(cap: number, run: () => Promise<T>) => {
      const o = payload.config.custom!.signup as Doc
      o.limits.helpSite = cap
      try {
        return await run()
      } finally {
        o.limits.helpSite = 20
      }
    }
    /** A target address of each kind, set up afresh: offered help without an account, offered with one, or not offered. */
    const target = async (kind: 'offered' | 'offeredWithAccount' | 'notOffered') => {
      const email = kind === 'offeredWithAccount' ? 'member@example.com' : fresh()
      if (kind !== 'notOffered') await fail(email, 6)
      return email
    }
    /** Starts over with `stored` requests already stored, each from its own network address. */
    const fillTo = async (stored: number) => {
      await clear()
      for (let i = 0; i < stored; i++) {
        const email = fresh()
        await fail(email, 6)
        expect((await seen(post(email))).status).toBe(202)
      }
      expect(await helps()).toHaveLength(stored)
    }
    const kinds = ['offered', 'offeredWithAccount', 'notOffered'] as const

    it('at the last slot: the request and every later one look the same, offered or not, with an account or without', async () => {
      const traces = await capped(3, async () => {
        const out: unknown[][] = []
        for (const kind of kinds) {
          await fillTo(2)
          const email = await target(kind)
          const mine = fresh()
          await fail(mine, 6)
          const trace = [await seen(post(email)), await seen(post(fresh())), await seen(post(mine))]
          const stored = (await helps()).map((h) => h.email)
          // The cap still holds, and the target was stored only if it was offered help.
          expect(stored).toHaveLength(3)
          expect(stored.includes(email)).toBe(kind !== 'notOffered')
          out.push(trace)
        }
        return out
      })
      for (const trace of traces) for (const answer of trace) expect(answer).toMatchObject(usual)
      expect(traces[1]).toEqual(traces[0])
      expect(traces[2]).toEqual(traces[0])
    })

    it('two at once at the last slot, the caller\'s own and a target: the same answers, offered or not, and never more than the cap stored', async () => {
      const traces = await capped(3, async () => {
        const out: unknown[][] = []
        for (const kind of kinds) {
          for (let round = 0; round < 2; round++) {
            await fillTo(2)
            const email = await target(kind)
            const mine = fresh()
            await fail(mine, 6)
            const pair = await Promise.all([seen(post(mine)), seen(post(email))])
            const later = await seen(post(fresh()))
            expect((await helps()).length).toBeLessThanOrEqual(3)
            out.push([...pair, later])
          }
        }
        return out
      })
      for (const trace of traces) for (const answer of trace) expect(answer).toMatchObject(usual)
      for (const trace of traces) expect(trace).toEqual(traces[0])
    })

    it('once the cap is full: the same answer for every address, nothing more stored, and nothing more counted', async () => {
      await capped(2, async () => {
        await fillTo(2)
        const answers = []
        for (const kind of kinds) answers.push(await seen(post(await target(kind))))
        for (const answer of answers) expect(answer).toMatchObject(usual)
        expect(answers[1]).toEqual(answers[0])
        expect(answers[2]).toEqual(answers[0])
        const counted = ((await payload.find({ collection: 'signup-attempts' as never, pagination: false, depth: 0, overrideAccess: true })).docs as Doc[]).filter((d) => d.kind === 'helpSite')
        expect(counted).toHaveLength(2)
        expect(await helps()).toHaveLength(2)
      })
    })

    it('a site-wide limiter that throws, rejects or answers anything but true stores nothing, logs it, and changes no answer (fail closed)', async () => {
      const o = payload.config.custom!.signup as Doc
      const warn = vi.spyOn(payload.logger, 'warn')
      const odd: [string, () => unknown][] = [
        ['throws', () => { throw new Error('made-up outage') }],
        ['rejects', () => Promise.reject(new Error('made-up outage'))],
        ['yes', () => 'yes'],
        ['one', () => 1],
        ['nothing', () => undefined],
        ['object', () => ({})],
      ]
      try {
        for (const [, answer] of odd) {
          await clear()
          o.rateLimit = (kind: string) => (kind === 'helpSite' ? answer() : true)
          const answers = []
          for (const kind of kinds) answers.push(await seen(post(await target(kind))))
          for (const a of answers) expect(a).toMatchObject(usual)
          expect(answers[1]).toEqual(answers[0])
          expect(answers[2]).toEqual(answers[0])
          expect(await helps()).toEqual([])
        }
      } finally {
        delete o.rateLimit
      }
      expect(warn.mock.calls.filter(([entry]) => String((entry as Doc)?.msg).includes('helpSite'))).toHaveLength(odd.length * 2)
    })

    it('a request that would be stored but can\'t be saved is logged and answered as usual', async () => {
      const real = payload.create.bind(payload)
      vi.spyOn(payload, 'create').mockImplementation(((args: Doc) => (args.collection === 'sign-in-help' ? Promise.reject(new Error('made-up outage')) : real(args as never))) as never)
      const error = vi.spyOn(payload.logger, 'error')
      const answers = []
      for (const kind of kinds) answers.push(await seen(post(await target(kind))))
      const logged = error.mock.calls.filter(([entry]) => String((entry as Doc)?.msg).includes('could not be saved')).length
      vi.restoreAllMocks()
      for (const a of answers) expect(a).toMatchObject(usual)
      expect(answers[1]).toEqual(answers[0])
      expect(answers[2]).toEqual(answers[0])
      expect(await helps()).toEqual([])
      expect(logged).toBe(2)
    })
  })

  it('asks a site\'s own limiter about the site-wide cap only for a request that would be stored, with the usual three arguments', async () => {
    const o = payload.config.custom!.signup as Doc
    const asked: unknown[][] = []
    o.rateLimit = (...args: unknown[]) => {
      if (args[0] === 'helpSite') asked.push(args)
      return true
    }
    try {
      const offered = fresh()
      await fail(offered, 6)
      await help(fresh())
      await help(offered)
    } finally {
      delete o.rateLimit
    }
    expect(asked).toHaveLength(1)
    expect(asked[0]!.slice(0, 2)).toEqual(['helpSite', 'all'])
    expect(asked[0]).toHaveLength(3)
  })

  it('caps staff notices for the whole site (staffNotice); requests past it are still stored', async () => {
    const o = payload.config.custom!.signup as Doc
    o.limits.staffNotice = 1
    try {
      const [first, second] = [fresh(), fresh()]
      await fail(first, 6)
      await fail(second, 6)
      await help(first)
      await help(second)
      await vi.waitFor(() => expect(notices).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(notices).toHaveLength(1)
      expect((await helps()).map((h) => h.email).sort()).toEqual([first, second].sort())
    } finally {
      o.limits.staffNotice = 30
    }
  })

  it('answers after the set time whether or not it stored anything, and never waits for the staff notice', async () => {
    const o = payload.config.custom!.signup as Doc
    const was = o.notifyStaff
    let release = () => undefined as void
    o.notifyStaff = (notice: Doc) => new Promise<void>((resolve) => (release = () => (notices.push(notice as never), resolve())))
    try {
      const offered = fresh()
      await fail(offered, 6)
      const timed = async (email: string) => {
        const start = performance.now()
        const answer = await help(email)
        return { answer, ms: performance.now() - start }
      }
      const stored = await timed(offered)
      const other = await timed(fresh())
      expect(stored.answer).toEqual(other.answer)
      for (const t of [stored, other]) {
        expect(t.ms).toBeGreaterThanOrEqual(490)
        expect(t.ms).toBeLessThan(1500)
      }
      // The notice was still waiting when the answer went out.
      expect(notices).toEqual([])
      release()
      await vi.waitFor(() => expect(notices).toHaveLength(1))
    } finally {
      o.notifyStaff = was
    }
  })

  it('refuses when the limiter breaks (fail closed)', async () => {
    const email = fresh()
    await fail(email, 6)
    const real = payload.create.bind(payload)
    vi.spyOn(payload, 'create').mockImplementation(((args: Doc) => (args.collection === 'signup-attempts' ? Promise.reject(new Error('made-up outage')) : real(args as never))) as never)
    await expect(help(email)).rejects.toMatchObject({ code: 'busy', status: 429 })
    vi.restoreAllMocks()
    expect(await helps()).toEqual([])
  })

  it('answers the same over HTTP, 202 with the same words, whether or not anything was stored', async () => {
    const offered = fresh()
    await fail(offered, 6)
    const post = (body: Doc, site: string | null = 'site-a') =>
      handleEndpoints({
        config: payload.config,
        request: new Request('http://localhost/api/signup/sign-in-help', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.60', ...(site ? { 'x-site': site } : {}) }, body: JSON.stringify(body) }),
      })
    const answers = [await post({ email: offered, message: 'Please help' }), await post({ email: fresh() }), await post({ email: 'member@example.com' })]
    for (const answer of answers) {
      expect(answer.status).toBe(202)
      expect(await answer.json()).toEqual({ ok: true, message: HELP_RECEIVED })
    }
    expect((await helps()).map((h) => h.email)).toEqual([offered])
    expect((await post({ email: 'nope' })).status).toBe(400)
    expect((await post({ email: offered }, null)).status).toBe(503)
  })
})

describe('who reads and handles help requests', () => {
  const seed = async () => {
    const [a, b] = [fresh(), fresh()]
    await fail(a, 6)
    await fail(b, 6)
    await help(a, 'site-a', 'Asked on site A')
    await help(b, 'site-b', 'Asked on site B')
    return { a: (await helps(a))[0]!, b: (await helps(b))[0]! }
  }
  const list = async (u: Doc | null) => ((await payload.find({ collection: 'sign-in-help' as never, depth: 0, ...as(u) })).docs as Doc[]).map((d) => d.email).sort()
  const refused = (work: Promise<unknown>) => expect(work).rejects.toMatchObject({ status: expect.toSatisfy((s: number) => s === 403 || s === 404) })

  it('shows nothing to anyone signed out or without the manager role, and lets them change nothing', async () => {
    const { a } = await seed()
    for (const who of [null, member]) {
      await refused(list(who))
      await refused(payload.findByID({ collection: 'sign-in-help' as never, id: a.id, ...as(who) }))
      await refused(payload.update({ collection: 'sign-in-help' as never, id: a.id, data: { handled: true } as never, ...as(who) }))
      await refused(payload.delete({ collection: 'sign-in-help' as never, id: a.id, ...as(who) }))
    }
    expect(await helps()).toHaveLength(2)
    const signedOut = await handleEndpoints({ config: payload.config, request: new Request('http://localhost/api/sign-in-help') })
    expect(signedOut.status).toBe(403)
  })

  it('shows a site\'s manager only that site\'s requests, and refuses reads, changes and deletes of another site\'s', async () => {
    const { a, b } = await seed()
    expect(await list(atA)).toEqual([a.email])
    expect(await list(atB)).toEqual([b.email])
    expect(await list(everywhere)).toEqual([a.email, b.email].sort())
    await refused(payload.findByID({ collection: 'sign-in-help' as never, id: b.id, ...as(atA) }))
    await refused(payload.update({ collection: 'sign-in-help' as never, id: b.id, data: { handled: true } as never, ...as(atA) }))
    await refused(payload.delete({ collection: 'sign-in-help' as never, id: b.id, ...as(atA) }))
    // A bulk change or delete reaches only the manager's own site.
    await payload.delete({ collection: 'sign-in-help' as never, where: {}, ...as(atA) })
    expect((await helps()).map((h) => h.email)).toEqual([b.email])
  })

  it('counts only an exact true from access.manage: a truthy value, a query or an error shows nothing', async () => {
    const { a } = await seed()
    for (const answer of [() => 1, () => 'yes', () => ({}), () => ({ email: { exists: true } }), () => { throw new Error('made-up outage') }, () => Promise.reject(new Error('made-up outage'))]) {
      manageAnswer = answer
      await refused(list(everywhere))
      await refused(payload.update({ collection: 'sign-in-help' as never, id: a.id, data: { handled: true } as never, ...as(everywhere) }))
      await refused(payload.delete({ collection: 'sign-in-help' as never, id: a.id, ...as(everywhere) }))
    }
    manageAnswer = () => true
    await refused(list(null))
    expect(await helps()).toHaveLength(2)
  })

  it('shows nothing unless the sites answer is exactly "all" or a list of ids (fail closed)', async () => {
    const { a } = await seed()
    const answers = [() => undefined, () => null, () => [], () => true, () => 'ALL', () => 'site-a', () => ({ site: { exists: true } }), () => [{ exists: true }], () => ['site-a', null], () => [''], () => { throw new Error('made-up outage') }]
    for (const answer of answers) {
      sitesAnswer = answer
      await refused(list(everywhere))
      await refused(payload.delete({ collection: 'sign-in-help' as never, id: a.id, ...as(everywhere) }))
    }
    sitesAnswer = () => ['site-a']
    expect(await list(everywhere)).toEqual([a.email])
    expect(await helps()).toHaveLength(2)
  })

  it('lets nobody create a request over the API, a manager of every site included', async () => {
    await refused(payload.create({ collection: 'sign-in-help' as never, data: { email: fresh(), site: 'site-a' } as never, ...as(everywhere) }))
    const { token } = await payload.login({ collection: 'users', data: { email: 'everywhere@example.com', password: PW } })
    const rest = await handleEndpoints({
      config: payload.config,
      request: new Request('http://localhost/api/sign-in-help', { method: 'POST', headers: { Authorization: `JWT ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ email: fresh(), site: 'site-a' }) }),
    })
    expect(rest.status).toBe(403)
    expect(await helps()).toEqual([])
  })

  it('keeps what was typed as typed: a manager can\'t change the address, the message or the site', async () => {
    const { a } = await seed()
    await payload.update({ collection: 'sign-in-help' as never, id: a.id, data: { email: 'changed@example.com', message: 'Changed', site: 'site-b' } as never, ...as(everywhere) })
    expect((await helps(a.email))[0]).toMatchObject({ email: a.email, message: 'Asked on site A', site: 'site-a', handled: false })
    // Moving a request to another site would hide it from its own managers.
    expect(await list(atA)).toEqual([a.email])
  })

  it('deletes a request when a manager ticks Handled, and leaves the others', async () => {
    const { a, b } = await seed()
    await payload.update({ collection: 'sign-in-help' as never, id: a.id, data: { handled: true } as never, ...as(atA) })
    expect((await helps()).map((h) => h.email)).toEqual([b.email])
  })

  it('keeps the failure record closed to everyone, managers included', async () => {
    await fail(fresh(), 1)
    for (const who of [null, member, everywhere]) {
      await refused(payload.find({ collection: 'sign-in-failures' as never, ...as(who) }))
      await refused(payload.create({ collection: 'sign-in-failures' as never, data: { kind: 'run', keyHash: 'x', at: new Date().toISOString() } as never, ...as(who) }))
      await refused(payload.delete({ collection: 'sign-in-failures' as never, where: {}, ...as(who) }))
    }
    expect(await failures()).toHaveLength(1)
  })
})

describe('retention', () => {
  it('deletes failure records after 7 days and help requests after 90, and keeps newer ones', async () => {
    const email = fresh()
    await fail(email, 6)
    await help(email)
    expect(await pruneSignupRequests(payload, new Date(Date.now() + 6 * DAY))).toMatchObject({ signInFailures: 0, helpRequests: 0 })
    expect(await pruneSignupRequests(payload, new Date(Date.now() + 8 * DAY))).toMatchObject({ signInFailures: 8, helpRequests: 0 })
    expect(await failures()).toEqual([])
    expect(await pruneSignupRequests(payload, new Date(Date.now() + 89 * DAY))).toMatchObject({ helpRequests: 0 })
    expect(await pruneSignupRequests(payload, new Date(Date.now() + 91 * DAY))).toMatchObject({ helpRequests: 1 })
    expect(await helps()).toEqual([])
  })
})

describe('dropped help requests', () => {
  const lastMinute = () => Date.now() - MINUTE
  const token = async (u: Doc) => ((await payload.login({ collection: 'users', data: { email: u.email, password: PW } })) as Doc).token as string
  const dropped = async (who: Doc | null, query = '') =>
    handleEndpoints({
      config: payload.config,
      request: new Request(`http://localhost/api/signup/sign-in-help/dropped${query}`, { headers: who ? { Authorization: `JWT ${await token(who)}` } : {} }),
    })

  it('counts a request the site-wide cap turned away, and nothing for one that was stored or never offered', async () => {
    const o = payload.config.custom!.signup as Doc
    o.limits.helpSite = 1
    try {
      const [first, second, third] = [fresh(), fresh(), fresh()]
      for (const email of [first, second, third]) await fail(email, 6)
      await help(first)
      expect(await droppedHelpCount(payload, lastMinute())).toBe(0)
      await help(fresh())
      expect(await droppedHelpCount(payload, lastMinute())).toBe(0)
      await help(second)
      await help(third)
      expect(await droppedHelpCount(payload, lastMinute())).toBe(2)
      expect(await helps()).toHaveLength(1)
      // Only a kind, a fixed key and a time: no address, no message.
      const rows = (await failures()).filter((f) => f.kind === 'dropped')
      expect(rows).toHaveLength(2)
      for (const row of rows) expect(Object.keys(row).sort()).toEqual(['at', 'id', 'keyHash', 'kind'])
      expect(JSON.stringify(rows)).not.toContain('example.com')
    } finally {
      o.limits.helpSite = 20
    }
  })

  it('counts a request that would be stored and couldn\'t be saved, and counts only inside the time asked for', async () => {
    const email = fresh()
    await fail(email, 6)
    const real = payload.create.bind(payload)
    vi.spyOn(payload, 'create').mockImplementation(((args: Doc) => (args.collection === 'sign-in-help' ? Promise.reject(new Error('made-up outage')) : real(args as never))) as never)
    await help(email, 'site-a', 'A made-up message')
    vi.restoreAllMocks()
    expect(await droppedHelpCount(payload, lastMinute())).toBe(1)
    expect(await droppedHelpCount(payload, Date.now() + 0)).toBe(0)
    expect(JSON.stringify(await failures())).not.toContain('made-up message')
  })

  it('refuses a time that hasn\'t passed, answers null when the count can\'t be read', async () => {
    await expect(droppedHelpCount(payload, Date.now() + DAY)).rejects.toThrow(/already passed/)
    await expect(droppedHelpCount(payload, Number.NaN)).rejects.toThrow(/already passed/)
    vi.spyOn(payload, 'count').mockRejectedValue(new Error('made-up outage'))
    expect(await droppedHelpCount(payload, lastMinute())).toBeNull()
  })

  it('gives managers who see every site the count, and refuses everyone else with nothing counted or changed', async () => {
    const o = payload.config.custom!.signup as Doc
    o.limits.helpSite = 1
    try {
      const [a, b] = [fresh(), fresh()]
      await fail(a, 6)
      await fail(b, 6)
      await help(a)
      await help(b)
    } finally {
      o.limits.helpSite = 20
    }
    const ok = await dropped(everywhere)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ dropped: 1, hours: 24 })
    expect(await (await dropped(everywhere, '?hours=168')).json()).toEqual({ dropped: 1, hours: 168 })
    // A manager of one site can't read a count that spans sites; a member and a signed-out visitor can't read it at all.
    for (const who of [atA, member, null]) {
      const refusal = await dropped(who)
      expect(refusal.status).toBe(403)
      expect(await refusal.json()).toEqual({ error: { code: 'forbidden', message: 'You can\'t do that.' } })
    }
    for (const bad of ['0', '169', '1.5', 'x', '']) expect((await dropped(everywhere, `?hours=${bad}`)).status).toBe(400)
    expect(await droppedHelpCount(payload, lastMinute())).toBe(1)
  })
})

describe('setup', () => {
  const base = { collections: [{ slug: 'users', auth: true, fields: [] }] }
  const start = (extra: Doc) => signupPlugin({ access: { manage: () => true }, ...extra })(base as never) as Config

  it('adds nothing unless signInHelp is set', () => {
    const off = start({})
    expect(off.collections!.map((c) => c.slug)).toEqual(['users', 'signup-requests', 'signup-attempts'])
    expect(off.endpoints!.map((e) => e.path)).not.toContain('/signup/sign-in-help')
    expect(off.collections![0]!.hooks?.afterError).toEqual([])
    const on = start({ signInHelp: true })
    expect(on.collections!.map((c) => c.slug)).toEqual(['users', 'signup-requests', 'signup-attempts', 'sign-in-failures', 'sign-in-help'])
    expect(on.endpoints!.map((e) => e.path)).toContain('/signup/sign-in-help')
    expect(on.endpoints!.map((e) => e.path)).toContain('/signup/sign-in-help/dropped')
    expect(off.endpoints!.map((e) => e.path)).not.toContain('/signup/sign-in-help/dropped')
    // Without scopeField there is no site to keep.
    expect(on.collections![4]!.fields.map((f) => (f as Doc).name)).toEqual(['email', 'message', 'handled'])
  })

  it('won\'t start with scopeField and no signInHelp.sites, so one site\'s managers can\'t be shown every site by default', () => {
    expect(() => start({ signInHelp: true, scopeField: 'site', scopeFor: () => 'site-a' })).toThrow(/signInHelp\.sites/)
    expect(() => start({ signInHelp: { sites: () => 'all' }, scopeField: 'site', scopeFor: () => 'site-a' })).not.toThrow()
  })

  it('refuses numbers that aren\'t whole and at least 1, and slugs already in use', () => {
    for (const bad of [{ stepUpAfter: 0 }, { stepUpWindowMinutes: 1.5 }, { helpAfterRuns: -1 }, { retentionDays: '90' }]) expect(() => start({ signInHelp: bad })).toThrow(/whole numbers/)
    expect(() => start({ signInHelp: true, slugs: { signInHelp: 'users' } })).toThrow(/already exist/)
  })
})
