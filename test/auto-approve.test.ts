import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { signupPlugin, submitSignup, verifySignup, type CheckResult, type StaffNotice } from '../src/index.js'

// Automatic approval in approval mode, and the staff notice. Made-up people at example.com, on a throwaway
// in-memory database.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let mongo: MongoMemoryReplSet
const mail: { to: string; subject: string; text: string }[] = []
const PW = 'correct horse battery'
const STAFF = ['queue@example.com', 'second@example.com']

/** What the site's `autoApprove` does next. */
let answer: () => unknown = () => true
let asked: Doc[] = []
let checkResult: CheckResult = {}
let confirmResult: CheckResult = {}
let approveThrows = false
let approved: string[] = []
let admin: Doc

const req = (extra: Doc = {}) => ({ headers: new Headers({ 'x-forwarded-for': '203.0.113.9' }), ...extra }) as Partial<PayloadRequest>
const users = async (email: string) => (await payload.find({ collection: 'users', where: { email: { equals: email } }, depth: 0, overrideAccess: true })).docs as Doc[]
const requests = async (email: string) => (await payload.find({ collection: 'signup-requests' as never, where: { email: { equals: email } }, depth: 0, overrideAccess: true, showHiddenFields: true })).docs as Doc[]
const setMode = (mode: string) => payload.updateGlobal({ slug: 'signup-settings' as never, data: { mode } as never, overrideAccess: true })
const tokenFrom = (to: string) => {
  const m = [...mail].reverse().find((x) => x.to === to && x.subject.startsWith('Confirm'))
  return decodeURIComponent(/token=([^\s]+)/.exec(m?.text ?? '')?.[1] ?? '')
}
const subjects = (to: string) => mail.filter((m) => m.to === to).map((m) => m.subject)
const staffMail = () => mail.filter((m) => STAFF.includes(m.to))
const ask = (email: string) => submitSignup(payload, { email, details: { name: 'Made Up' } }, req())
const confirm = (email: string, extra: Doc = {}) => verifySignup(payload, { token: tokenFrom(email), password: PW }, req(extra))
const login = (email: string) => payload.login({ collection: 'users', data: { email, password: PW } })
const options = () => payload.config.custom!.signup as Doc
let n = 0
const fresh = () => `applicant${++n}@example.com`

/** Still waiting, with an account that can't sign in, and the "request is in" email but no "you're in". */
const expectWaiting = async (email: string) => {
  const [request] = await requests(email)
  expect([request?.status, request?.decidedAt ?? null, request?.decidedBy ?? null]).toEqual(['pending', null, null])
  expect((await users(email))[0]?.signupStatus).toBe('pending')
  await expect(login(email)).rejects.toMatchObject({ status: 403 })
  expect(subjects(email)).toEqual(['Confirm your email to finish signing up', 'Thanks, your request is in'])
  expect(approved).not.toContain(email)
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://site.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('signup-auto'), ensureIndexes: true }),
      email: (() => ({
        name: 'test',
        defaultFromAddress: 'noreply@example.com',
        defaultFromName: 'Test',
        sendEmail: async (m: { to: string; subject: string; text: string }) => void mail.push({ to: m.to, subject: m.subject, text: m.text }),
      })) as never,
      collections: [{ slug: 'users', auth: true, access: { read: () => true }, fields: [{ name: 'name', type: 'text' }, { name: 'role', type: 'text' }, { name: 'young', type: 'checkbox' }] }],
      admin: { user: 'users' },
      plugins: [
        signupPlugin({
          answerAfterMs: 500,
          fields: [{ name: 'name', type: 'text', required: true }],
          checks: [() => checkResult],
          confirmChecks: [() => confirmResult],
          onApprove: async ({ user }) => {
            if (approveThrows) throw new Error('made-up refusal')
            approved.push(String(user.email))
          },
          autoApprove: (args) => {
            asked.push(args)
            return answer() as boolean
          },
          notifyStaff: STAFF,
          access: { manage: (({ req: r }: { req: PayloadRequest }) => (r.user as { role?: string } | null)?.role === 'staff') as never },
          rateLimit: async () => true,
        }),
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  admin = (await payload.create({ collection: 'users', data: { email: 'staff@example.com', password: 'staff password long', name: 'Staff', role: 'staff' } as never, overrideAccess: true })) as Doc
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

beforeEach(async () => {
  vi.restoreAllMocks()
  answer = () => true
  asked = []
  checkResult = {}
  confirmResult = {}
  approveThrows = false
  approved = []
  mail.length = 0
  options().notifyStaff = STAFF
  await setMode('approval')
})

describe('automatic approval in approval mode', () => {
  it('approves a clean request the way staff would, with nobody recorded as deciding, and tells staff nothing', async () => {
    const email = fresh()
    await ask(email)
    expect(await confirm(email)).toEqual({ status: 'active' })
    const [request] = await requests(email)
    expect(request).toMatchObject({ status: 'approved', decidedBy: null, tokenHash: null })
    expect(new Date(request?.decidedAt).getTime()).toBeGreaterThan(Date.now() - 60_000)
    expect((await users(email))[0]?.signupStatus).toBe('active')
    expect(approved).toEqual([email])
    expect(subjects(email)).toEqual(['Confirm your email to finish signing up', 'You\'re in'])
    expect(staffMail()).toEqual([])
    expect((await login(email)).user?.email).toBe(email)
    // The rule saw the waiting request and its account, without the link's hash or what checks set.
    expect(asked).toHaveLength(1)
    expect(asked[0]!.request).toMatchObject({ email, status: 'pending' })
    expect(asked[0]!.request).not.toHaveProperty('tokenHash')
    expect(asked[0]!.request).not.toHaveProperty('userData')
    expect(asked[0]!.user).toMatchObject({ email, signupStatus: 'pending' })
  })

  it('records no reviewer even when the person confirming is signed in', async () => {
    const email = fresh()
    await ask(email)
    expect(await confirm(email, { user: { ...admin, collection: 'users' } })).toEqual({ status: 'active' })
    expect((await requests(email))[0]).toMatchObject({ status: 'approved', decidedBy: null })
  })

  it('leaves the request for staff on any answer but exactly true, and tells them why', async () => {
    for (const other of [() => 1, () => 'yes', () => ({}), () => false, () => undefined, () => null, async () => 'true']) {
      mail.length = 0
      answer = other
      const email = fresh()
      await ask(email)
      expect(await confirm(email)).toEqual({ status: 'pending' })
      await expectWaiting(email)
      expect(staffMail().map((m) => m.to)).toEqual(STAFF)
      expect(staffMail()[0]!.text).toContain('rule for automatic approval left it for a person')
    }
  })

  it('leaves the request for staff when the rule throws or rejects (fail closed)', async () => {
    for (const broken of [() => { throw new Error('made-up outage') }, () => Promise.reject(new Error('made-up outage'))]) {
      mail.length = 0
      answer = broken
      const email = fresh()
      await ask(email)
      expect(await confirm(email)).toEqual({ status: 'pending' })
      await expectWaiting(email)
      expect(staffMail()[0]!.text).toContain('didn\'t go through')
    }
  })

  it('never asks the rule about a request a check flagged, at asking or at confirm', async () => {
    const first = fresh()
    checkResult = { flag: 'needs a look' }
    await ask(first)
    checkResult = {}
    expect(await confirm(first)).toEqual({ status: 'pending' })
    await expectWaiting(first)

    const second = fresh()
    await ask(second)
    confirmResult = { flag: 'changed since' }
    expect(await confirm(second)).toEqual({ status: 'pending' })
    await expectWaiting(second)

    expect(asked).toEqual([])
    expect(staffMail().filter((m) => m.to === STAFF[0]).map((m) => m.text)).toEqual([expect.stringContaining('A check flagged it'), expect.stringContaining('A check flagged it')])
  })

  it('changes nothing when the site\'s onApprove refuses: still waiting, no "you\'re in", staff told', async () => {
    approveThrows = true
    const email = fresh()
    await ask(email)
    expect(await confirm(email)).toEqual({ status: 'pending' })
    await expectWaiting(email)
    expect(staffMail()[0]!.text).toContain('didn\'t go through')
    // Staff can still decide it once the site's rule lets them.
    approveThrows = false
    await payload.update({ collection: 'signup-requests' as never, id: (await requests(email))[0]!.id, data: { status: 'approved' } as never, overrideAccess: false, user: { ...admin, collection: 'users' } as never })
    expect((await requests(email))[0]).toMatchObject({ status: 'approved', decidedBy: admin.id })
  })

  it('leaves the request for staff when the account can\'t be read or isn\'t waiting (stand-in read)', async () => {
    const real = payload.findByID.bind(payload)
    for (const stand of [null, { signupStatus: 'active' }, { signupStatus: undefined }]) {
      mail.length = 0
      asked = []
      const email = fresh()
      await ask(email)
      vi.spyOn(payload, 'findByID').mockImplementation(((args: Doc) => (args.collection === 'users' ? Promise.resolve(stand) : real(args as never))) as never)
      expect(await confirm(email)).toEqual({ status: 'pending' })
      vi.restoreAllMocks()
      await expectWaiting(email)
      expect(asked).toEqual([])
      expect(staffMail()[0]!.text).toContain('didn\'t go through')
    }
  })

  it('approves only in approval mode: shut since asking, it waits without the rule; open mode tells staff nothing', async () => {
    const shut = fresh()
    await ask(shut)
    await setMode('closed')
    expect(await confirm(shut)).toEqual({ status: 'pending' })
    await expectWaiting(shut)
    expect(staffMail()[0]!.text).not.toContain('automatic')

    mail.length = 0
    await setMode('open')
    const open = fresh()
    await ask(open)
    expect(await confirm(open)).toEqual({ status: 'active' })
    expect(asked).toEqual([])
    expect(staffMail()).toEqual([])
  })

  it('waits for staff inside a caller\'s transaction, without asking the rule', async () => {
    const email = fresh()
    await ask(email)
    const transactionID = (await payload.db.beginTransaction()) as string
    expect(await confirm(email, { transactionID })).toEqual({ status: 'pending' })
    await payload.db.commitTransaction(transactionID)
    expect(asked).toEqual([])
    // Staff hear that it's waiting. Automatic approval wasn't tried, so nothing is said to have failed.
    expect(staffMail().map((m) => m.to)).toEqual(STAFF)
    expect(staffMail()[0]!.text).not.toContain('automatically')
    expect((await requests(email))[0]?.status).toBe('pending')
    expect((await users(email))[0]?.signupStatus).toBe('pending')
  })

  it('does not approve a request staff decided in the same moment', async () => {
    const email = fresh()
    await ask(email)
    answer = async () => {
      await payload.update({ collection: 'signup-requests' as never, id: (await requests(email))[0]!.id, data: { status: 'declined' } as never, overrideAccess: false, user: { ...admin, collection: 'users' } as never })
      return true
    }
    expect(await confirm(email)).toEqual({ status: 'pending' })
    expect((await requests(email))[0]).toMatchObject({ status: 'declined', decidedBy: admin.id })
    expect(await users(email)).toEqual([])
    expect(subjects(email)).not.toContain('You\'re in')
  })
})

describe('the staff notice', () => {
  it('names nobody by default: the reason and the link to the request, and nothing about the applicant', async () => {
    answer = () => false
    const email = fresh()
    await ask(email)
    await confirm(email)
    const id = (await requests(email))[0]!.id
    for (const m of staffMail()) {
      expect(m.subject).toBe('A sign-up request is waiting for you')
      expect(m.text).toContain(`https://site.example.com/admin/collections/signup-requests/${id}`)
      expect(m.text).not.toContain(email)
      expect(m.text).not.toContain('Made Up')
    }
  })

  it('calls the site\'s own function with the reason and the request, without the link\'s hash or what checks set', async () => {
    const notices: (StaffNotice & Doc)[] = []
    options().notifyStaff = (notice: StaffNotice) => void notices.push(notice)
    answer = () => false
    checkResult = { userData: { young: true } }
    const email = fresh()
    await ask(email)
    await confirm(email)
    expect(staffMail()).toEqual([])
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ about: 'request', reason: 'notApproved', request: { email, status: 'pending' } })
    expect(notices[0]!.request).not.toHaveProperty('tokenHash')
    expect(notices[0]!.request).not.toHaveProperty('userData')
    expect(notices[0]!.url).toContain('/admin/collections/signup-requests/')
  })

  it('changes nothing when the notice fails: the confirm still answers and the request still waits', async () => {
    options().notifyStaff = () => {
      throw new Error('made-up notice failure')
    }
    answer = () => false
    const email = fresh()
    await ask(email)
    expect(await confirm(email)).toEqual({ status: 'pending' })
    await expectWaiting(email)
  })

  it('sends nothing without notifyStaff', async () => {
    options().notifyStaff = undefined
    answer = () => false
    const email = fresh()
    await ask(email)
    expect(await confirm(email)).toEqual({ status: 'pending' })
    expect(mail.map((m) => m.to)).toEqual([email, email])
  })
})

describe('setup', () => {
  const start = (extra: Doc) => () => signupPlugin({ access: { manage: () => true }, ...extra })({ collections: [{ slug: 'users', auth: true, fields: [] }] } as never)
  it('refuses an autoApprove that isn\'t a function, and a notifyStaff that isn\'t a function or a list of addresses', () => {
    expect(start({ autoApprove: true })).toThrow(/autoApprove/)
    expect(start({ notifyStaff: 'queue@example.com' })).toThrow(/notifyStaff/)
    expect(start({ notifyStaff: ['queue@example.com', 'not an address'] })).toThrow(/notifyStaff/)
    expect(start({ notifyStaff: ['queue@example.com'], autoApprove: () => true })).not.toThrow()
  })
})
