import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { RECEIVED, signupPlugin, submitSignup } from '../src/index.js'
import { addressFromProxyHeaders } from '../src/index.js'
import type { ResolvedSignup } from '../src/types.js'
import { hashKey } from '../src/util.js'

// The built-in rate limiter, the form-posted confirm button, and the API refusing signed-out account creation.
// Made-up people at example.com, on a throwaway in-memory database.
let payload: Payload
let mongo: MongoMemoryReplSet
const mail: { to: string; text: string }[] = []
const from = (address: string) => ({ headers: new Headers({ 'x-forwarded-for': address }) }) as Partial<PayloadRequest>
const ask = (email: string, address: string) => submitSignup(payload, { email, details: { name: 'Made Up' } }, from(address))

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    key: 'builtin',
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://site.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('signup-builtin'), ensureIndexes: true }),
      email: (() => ({ name: 'test', defaultFromAddress: 'noreply@example.com', defaultFromName: 'Test', sendEmail: async (m: { to: string; text: string }) => void mail.push(m) })) as never,
      collections: [{ slug: 'users', auth: true, access: { create: () => true }, fields: [{ name: 'name', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [signupPlugin({ answerAfterMs: 500, clientAddress: addressFromProxyHeaders, fields: [{ name: 'name', type: 'text' }], limits: { address: 2, email: 1 }, forceMode: 'approval', access: { manage: () => false } })],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  await payload.create({ collection: 'users', data: { email: 'first@example.com', password: 'first user password' } as never, overrideAccess: true })
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('the built-in rate limiter', () => {
  it('counts per address and per email, and stores only hashes', async () => {
    await expect(ask('a@example.com', '198.51.100.1')).resolves.toEqual({ ok: true, message: RECEIVED })
    // Second ask for the same email, from another address: over the email limit, so quietly nothing.
    const before = mail.length
    await expect(ask('a@example.com', '198.51.100.2')).resolves.toEqual({ ok: true, message: RECEIVED })
    expect(mail.length).toBe(before)
    await ask('b@example.com', '198.51.100.1')
    await expect(ask('c@example.com', '198.51.100.1')).rejects.toMatchObject({ code: 'busy', status: 429 })
    const stored = JSON.stringify((await payload.find({ collection: 'signup-attempts' as never, pagination: false, overrideAccess: true })).docs)
    expect(stored).not.toMatch(/198\.51\.100|example\.com/)
    expect(stored).toMatch(/[0-9a-f]{64}/)
  })

  it('gives each client address its own count through the real endpoint, so one person can’t use up everyone’s', async () => {
    // Before the fix, the endpoint's request reached the limiter without headers, so every visitor shared "unknown".
    const post = (email: string, address: string) =>
      handleEndpoints({
        config: payload.config,
        request: new Request('http://localhost/api/signup/request', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': address },
          body: JSON.stringify({ email, details: { name: 'Made Up' } }),
        }),
      })
    expect((await post('f1@example.com', '198.51.100.41')).status).toBe(202)
    expect((await post('f2@example.com', '198.51.100.41')).status).toBe(202)
    expect((await post('f3@example.com', '198.51.100.41')).status).toBe(429)
    // Another client still gets in.
    expect((await post('f4@example.com', '198.51.100.42')).status).toBe(202)
  })
})

describe('the built-in rate limiter with tries made at the same moment', () => {
  const o = () => payload.config.custom!.signup as ResolvedSignup
  const attemptsFor = async (kind: string, key: string) =>
    (await payload.count({ collection: 'signup-attempts' as never, where: { and: [{ kind: { equals: kind } }, { keyHash: { equals: hashKey(payload.secret, kind, key) } }] }, overrideAccess: true })).totalDocs
  // These bursts would use up the site's hourly count, so it's raised here and the tries are cleared afterwards.
  let site = 0
  beforeAll(() => {
    site = o().limits.site!
    o().limits.site = 10_000
  })
  afterAll(async () => {
    o().limits.site = site
    await payload.delete({ collection: 'signup-attempts' as never, where: { kind: { equals: 'site' } }, overrideAccess: true })
  })

  it.each([1, 2, 5])('never allows more than the limit of %i, over repeated bursts, and counts only the allowed tries', async (limit) => {
    const was = o().limits.address
    o().limits.address = limit
    try {
      for (let round = 0; round < 4; round++) {
        const address = `192.0.2.${limit * 10 + round}`
        const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => ask(`burst-${limit}-${round}-${i}@example.com`, address)))
        let allowed = results.filter((x) => x.status === 'fulfilled').length
        expect(allowed).toBeLessThanOrEqual(limit)
        for (const x of results) if (x.status === 'rejected') expect(x.reason).toMatchObject({ code: 'busy', status: 429 })
        expect(await attemptsFor('address', address)).toBe(allowed)
        // Refused tries left nothing behind: what the burst didn't use is still there, and no more.
        for (; allowed < limit; allowed++) await expect(ask(`after-${limit}-${round}-${allowed}@example.com`, address)).resolves.toBeTruthy()
        await expect(ask(`over-${limit}-${round}@example.com`, address)).rejects.toMatchObject({ code: 'busy' })
        expect(await attemptsFor('address', address)).toBe(limit)
      }
    } finally {
      o().limits.address = was
    }
  })

  it('holds the email limit too: one burst for one address sends at most one email', async () => {
    const email = 'burst-one@example.com'
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => ask(email, `192.0.2.${200 + i}`)))
    expect(results.map((x) => x.status)).toEqual(Array(10).fill('fulfilled'))
    expect(mail.filter((m) => m.to === email).length).toBeLessThanOrEqual(1)
    expect(await attemptsFor('email', email)).toBeLessThanOrEqual(1)
  })

  it('refuses, and keeps no try, when the count can’t be read', async () => {
    const spy = vi.spyOn(payload, 'count').mockRejectedValue(new Error('made-up database outage'))
    try {
      await expect(ask('uncounted@example.com', '192.0.2.250')).rejects.toMatchObject({ code: 'busy' })
    } finally {
      spy.mockRestore()
    }
    expect((await payload.find({ collection: 'signup-attempts' as never, where: { keyHash: { equals: hashKey(payload.secret, 'address', '192.0.2.250') } }, overrideAccess: true })).totalDocs).toBe(0)
  })
})

describe('addressFromProxyHeaders, given as clientAddress', () => {
  const post = (email: string, headers: Record<string, string>) =>
    handleEndpoints({
      config: payload.config,
      request: new Request('http://localhost/api/signup/request', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ email, details: { name: 'Made Up' } }) }),
    })

  it('uses x-real-ip when present, so a faked first x-forwarded-for entry makes no new count', async () => {
    const real = { 'x-real-ip': '198.51.100.80' }
    expect((await post('g1@example.com', { ...real, 'x-forwarded-for': '203.0.113.1' })).status).toBe(202)
    expect((await post('g2@example.com', { ...real, 'x-forwarded-for': '203.0.113.2' })).status).toBe(202)
    expect((await post('g3@example.com', { ...real, 'x-forwarded-for': '203.0.113.3, 198.51.100.80' })).status).toBe(429)
  })

  it('without x-real-ip, uses the last x-forwarded-for entry, the one the proxy added, not the visitor’s first', async () => {
    expect((await post('h1@example.com', { 'x-forwarded-for': '203.0.113.11, 198.51.100.81' })).status).toBe(202)
    expect((await post('h2@example.com', { 'x-forwarded-for': '203.0.113.12, 198.51.100.81' })).status).toBe(202)
    expect((await post('h3@example.com', { 'x-forwarded-for': '203.0.113.13, 198.51.100.81' })).status).toBe(429)
  })
})

describe('the email link', () => {
  it('keeps the form, with a message, when the two passwords differ, and makes nothing', async () => {
    await ask('e@example.com', '198.51.100.10')
    const token = decodeURIComponent(/token=(\S+)/.exec(mail.filter((m) => m.to === 'e@example.com').at(-1)!.text)![1]!)
    const endpoint = payload.config.endpoints!.find((e) => e.path === '/signup/verify' && e.method === 'post')!
    const form = new Request('https://site.example.com/api/signup/verify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(token)}&password=first+long+password&confirm=other+long+password` })
    const html = await (await endpoint.handler(Object.assign(form, { payload }) as never)).text()
    expect(html).toContain('role="alert"')
    expect(html).toContain('<label for="password">')
    expect((await payload.find({ collection: 'users', where: { email: { equals: 'e@example.com' } }, overrideAccess: true })).totalDocs).toBe(0)
  })

  it('verifies when the confirm button posts the form', async () => {
    await ask('d@example.com', '198.51.100.9')
    const token = decodeURIComponent(/token=(\S+)/.exec(mail.filter((m) => m.to === 'd@example.com').at(-1)!.text)![1]!)
    const endpoint = payload.config.endpoints!.find((e) => e.path === '/signup/verify' && e.method === 'post')!
    const form = new Request('https://site.example.com/api/signup/verify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(token)}&password=correct+horse+battery&confirm=correct+horse+battery` })
    const res = await endpoint.handler(Object.assign(form, { payload }) as never)
    expect(await res.text()).toContain('A person will look at your request')
    const [user] = (await payload.find({ collection: 'users', where: { email: { equals: 'd@example.com' } }, overrideAccess: true })).docs as { signupStatus?: string }[]
    expect(user!.signupStatus).toBe('pending')
  })
})

describe('accounts only through sign-up', () => {
  it('refuses a signed-out API create once the site has users, even where the collection allows creating', async () => {
    await expect(payload.create({ collection: 'users', data: { email: 'sneaky@example.com', password: 'a long password' } as never, overrideAccess: false, req: { payloadAPI: 'REST' } as never })).rejects.toThrow()
  })

  it('lets only Sign-up’s exact internal mark through, never a look-alike (2026-11-11)', async () => {
    for (const mark of ['true', 1, {}, 'yes']) {
      await expect(
        payload.create({ collection: 'users', data: { email: 'lookalike@example.com', password: 'a long password' } as never, overrideAccess: false, context: { signupInternal: mark }, req: { payloadAPI: 'REST' } as never }),
        String(mark),
      ).rejects.toThrow()
    }
    expect((await payload.find({ collection: 'users', where: { email: { equals: 'lookalike@example.com' } }, overrideAccess: true })).totalDocs).toBe(0)
  })
})
