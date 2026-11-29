import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { signupPlugin, submitSignup, verifySignup } from '../src/index.js'

// Approving without database transactions, which a host has to ask for by name, and the startup refusal otherwise.
// Made-up people at example.com, on a throwaway in-memory database with transactions turned off in the adapter.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let mongo: MongoMemoryReplSet
let plain: Payload
const mail: { to: string; subject: string }[] = []
const PW = 'correct horse battery'

let answer = true
let approveThrows = false
let activationThrows = false
/** What the account's status was in the database while `onApprove` ran, and what `onApprove` was given. */
let seen: { stored: unknown; given: unknown }[] = []

const req = () => ({ headers: new Headers() }) as Partial<PayloadRequest>
let n = 0
const fresh = () => `plain${++n}@example.com`
const users = async (email: string) => (await plain.find({ collection: 'users', where: { email: { equals: email } }, depth: 0, overrideAccess: true })).docs as Doc[]
const requests = async (email: string) => (await plain.find({ collection: 'signup-requests' as never, where: { email: { equals: email } }, depth: 0, overrideAccess: true })).docs as Doc[]
const tokenFrom = (to: string) => {
  const m = [...mail].reverse().find((x) => x.to === to && x.subject.startsWith('Confirm')) as Doc | undefined
  return decodeURIComponent(/token=([^\s]+)/.exec(m?.text ?? '')?.[1] ?? '')
}
const waiting = async (email: string) => {
  const [request] = await requests(email)
  expect([request?.status, request?.decidedAt ?? null]).toEqual(['pending', null])
  expect((await users(email))[0]?.signupStatus).toBe('pending')
  await expect(plain.login({ collection: 'users', data: { email, password: PW } })).rejects.toMatchObject({ status: 403 })
  expect(mail.filter((m) => m.to === email).map((m) => m.subject)).not.toContain('You\'re in')
}
/** Asked and confirmed, waiting for staff (automatic approval answers no). */
const confirmed = async (email: string) => {
  answer = false
  await submitSignup(plain, { email, details: {} }, req())
  expect(await verifySignup(plain, { token: tokenFrom(email), password: PW }, req())).toEqual({ status: 'pending' })
  answer = true
}
const staffApprove = async (email: string) => plain.update({ collection: 'signup-requests' as never, id: (await requests(email))[0]!.id, data: { status: 'approved' } as never, overrideAccess: true })

const config = (allowWithoutTransactions?: boolean) =>
  buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    serverURL: 'https://site.example.com',
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri(allowWithoutTransactions ? 'signup-plain' : 'signup-plain-refused'), ensureIndexes: true, transactionOptions: false }),
    email: (() => ({
      name: 'test',
      defaultFromAddress: 'noreply@example.com',
      defaultFromName: 'Test',
      sendEmail: async (m: { to: string; subject: string; text: string }) => void mail.push(m),
    })) as never,
    collections: [
      {
        slug: 'users',
        auth: true,
        access: { read: () => true },
        fields: [{ name: 'name', type: 'text' }],
        hooks: {
          beforeChange: [
            ({ data }) => {
              if (activationThrows && data?.signupStatus === 'active') throw new Error('made-up failure while activating')
              return data
            },
          ],
        },
      },
    ],
    admin: { user: 'users' },
    plugins: [
      signupPlugin({
        answerAfterMs: 500,
        forceMode: 'approval',
        ...(allowWithoutTransactions === undefined ? {} : { allowWithoutTransactions }),
        autoApprove: () => answer,
        onApprove: async ({ user, payload }) => {
          const stored = ((await payload.findByID({ collection: 'users', id: user.id as string, depth: 0, overrideAccess: true })) as Doc).signupStatus
          seen.push({ stored, given: user.signupStatus })
          if (approveThrows) throw new Error('made-up refusal')
        },
        access: { manage: () => true },
        rateLimit: async () => true,
      }),
    ],
  })

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  plain = await getPayload({ key: 'plain', config: await config(true) })
  const models = (plain.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  // The very first account is allowed through without sign-up; make it here so sign-up's accounts aren't first.
  await plain.create({ collection: 'users', data: { email: 'first@example.com', password: PW } as never, overrideAccess: true })
}, 180_000)

afterAll(async () => {
  await plain?.destroy()
  await mongo?.stop()
})

beforeEach(() => {
  answer = true
  approveThrows = false
  activationThrows = false
  seen = []
  mail.length = 0
})

describe('starting up', () => {
  it('refuses to start on a database without transactions unless the host allows it by name', async () => {
    await expect(getPayload({ key: 'refused-default', config: await config() })).rejects.toThrow(/no transactions.*allowWithoutTransactions/)
    await expect(getPayload({ key: 'refused-false', config: await config(false) })).rejects.toThrow(/no transactions/)
  })

  it('starts when the host allows it', () => {
    expect((plain.config.custom!.signup as Doc).allowWithoutTransactions).toBe(true)
  })
})

describe('approving without transactions', () => {
  it('runs onApprove while the account still can\'t sign in, and hands it the account as it will be', async () => {
    const email = fresh()
    await confirmed(email)
    await staffApprove(email)
    expect(seen).toEqual([{ stored: 'pending', given: 'active' }])
    expect((await users(email))[0]?.signupStatus).toBe('active')
    expect((await requests(email))[0]).toMatchObject({ status: 'approved' })
    expect((await plain.login({ collection: 'users', data: { email, password: PW } })).user?.email).toBe(email)
  })

  it('keeps the account waiting when onApprove refuses an automatic approval', async () => {
    approveThrows = true
    const email = fresh()
    await submitSignup(plain, { email, details: {} }, req())
    expect(await verifySignup(plain, { token: tokenFrom(email), password: PW }, req())).toEqual({ status: 'pending' })
    await waiting(email)
  })

  it('keeps the account waiting when onApprove refuses a staff approval', async () => {
    const email = fresh()
    await confirmed(email)
    approveThrows = true
    await expect(staffApprove(email)).rejects.toThrow()
    await waiting(email)
  })

  it('sets the account and the request back to waiting when activating the account fails', async () => {
    const email = fresh()
    await confirmed(email)
    activationThrows = true
    await expect(staffApprove(email)).rejects.toThrow()
    activationThrows = false
    await waiting(email)
    // Staff can decide it again once the failure is fixed.
    await staffApprove(email)
    expect((await users(email))[0]?.signupStatus).toBe('active')
  })
})
