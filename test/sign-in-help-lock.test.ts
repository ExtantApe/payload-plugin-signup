import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { HELP_RECEIVED, needsSignInHelp, needsStepUp, requestSignInHelp, signupPlugin } from '../src/index.js'

// Sign-in help with Payload's own lock left at its default (5 tries), and the default client address (none). Made-up
// people at example.com, on a throwaway in-memory database.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let mongo: MongoMemoryReplSet
const PW = 'correct horse battery'
let notify: () => Promise<void> = async () => undefined
const notices: unknown[] = []

const restLogin = (email: string) =>
  handleEndpoints({ config: payload.config, request: new Request('http://localhost/api/users/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'wrong password here' }) }) })
const helps = async (email: string) => (await payload.find({ collection: 'sign-in-help' as never, where: { email: { equals: email } }, pagination: false, depth: 0, overrideAccess: true })).docs as Doc[]

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    key: 'lock',
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://site.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('signup-lock'), ensureIndexes: true }),
      email: (() => ({ name: 'test', defaultFromAddress: 'noreply@example.com', defaultFromName: 'Test', sendEmail: async () => undefined })) as never,
      // `auth: true`: Payload's default lock, 5 tries then locked for 10 minutes.
      collections: [{ slug: 'users', auth: true, access: { read: () => true }, fields: [] }],
      admin: { user: 'users' },
      plugins: [
        signupPlugin({
          answerAfterMs: 500,
          access: { manage: () => false },
          signInHelp: true,
          notifyStaff: async (notice) => {
            await notify()
            notices.push(notice)
          },
        }),
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  await payload.create({ collection: 'users', data: { email: 'member@example.com', password: PW } as never, overrideAccess: true })
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('with Payload\'s default lock on', () => {
  it('counts a locked account\'s failures, so help is offered to an address with an account and one without alike', async () => {
    const real = 'member@example.com'
    const none = 'nobody-here@example.com'
    for (let i = 0; i < 6; i++) for (const email of [real, none]) await restLogin(email)
    // Payload locked the account part-way, so its later tries ended in the lock's error, not a wrong password.
    const [account] = (await payload.find({ collection: 'users', where: { email: { equals: real } }, depth: 0, overrideAccess: true, showHiddenFields: true })).docs as Doc[]
    expect(new Date(account!.lockUntil).getTime()).toBeGreaterThan(Date.now())
    expect([await needsStepUp(payload, real), await needsStepUp(payload, none)]).toEqual(['yes', 'yes'])
    expect([await needsSignInHelp(payload, real), await needsSignInHelp(payload, none)]).toEqual([true, true])
  })

  it('answers a help request the same way and in the same time for both, with a slow staff notice', async () => {
    notify = () => new Promise((resolve) => setTimeout(resolve, 1500))
    const timed = async (email: string) => {
      const start = performance.now()
      const answer = await requestSignInHelp(payload, { email }, { headers: new Headers() })
      return { answer, ms: performance.now() - start }
    }
    const a = await timed('member@example.com')
    const b = await timed('nobody-here@example.com')
    expect(a.answer).toEqual({ ok: true, message: HELP_RECEIVED })
    expect(b.answer).toEqual(a.answer)
    expect(Math.abs(a.ms - b.ms)).toBeLessThan(150)
    expect(a.ms).toBeLessThan(1200)
    expect([(await helps('member@example.com')).length, (await helps('nobody-here@example.com')).length]).toEqual([1, 1])
    await vi.waitFor(() => expect(notices).toHaveLength(2), { timeout: 4000 })
  })
})

describe('the default client address', () => {
  it('reads no headers, so a forwarded header makes no per-address count', async () => {
    expect((payload.config.custom!.signup as Doc).clientAddress({ headers: new Headers({ 'x-real-ip': '203.0.113.5', 'x-forwarded-for': '203.0.113.6' }) })).toBeNull()
    await requestSignInHelp(payload, { email: 'someone-else@example.com' }, { headers: new Headers({ 'x-forwarded-for': '203.0.113.7' }) })
    const kinds = ((await payload.find({ collection: 'signup-attempts' as never, pagination: false, depth: 0, overrideAccess: true })).docs as Doc[]).map((d) => d.kind)
    expect(kinds).not.toContain('help')
    expect(kinds).toContain('helpSite')
  })
})
