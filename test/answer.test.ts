import { inspect } from 'node:util'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload, type PayloadRequest } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { RECEIVED, signupPlugin, submitSignup, verifySignup } from '../src/index.js'
import type { ResolvedSignup } from '../src/types.js'
import { safeError } from '../src/util.js'

// When a request is answered, what outlives the answer, and what reaches the logs. Made-up people at example.com,
// a stub mailer and stub errors, on a throwaway in-memory database.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const ANSWER = 800
/** How late an answer may be on a busy machine. */
const LATE = 400
/** A mailer slower than the answer. */
const SLOW = 1700

let payload: Payload
let mongo: MongoMemoryReplSet
let options: ResolvedSignup
const sent: { to: string; subject: string; text: string }[] = []
type Mailer = 'instant' | 'slow' | 'throws' | 'hangs'
let mailer: Mailer = 'instant'
/** Lets go of every hung send, so nothing is left running after a test. */
let hung: (() => void)[] = []
let broken: 'limiter' | 'human' | 'check' | 'confirmCheck' | null = null
let emailLimitReached: string | null = null
let checkDelay = 0

/** An error as a mail server or a database throws it: the address and name are all over it. */
const LEAK = /kid@example\.test|Kid Example/
const leaky = () =>
  Object.assign(new Error('550 refused for Kid Example <kid@example.test>'), {
    code: 'EENVELOPE',
    rejected: ['kid@example.test'],
    envelope: { to: ['kid@example.test'] },
    keyValue: { email: 'kid@example.test' },
    response: '550 kid@example.test',
    cause: new Error('kid@example.test'),
  })

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const req = () => ({ headers: new Headers({ 'x-forwarded-for': '203.0.113.7' }) }) as Partial<PayloadRequest>
const ask = (email: string) => submitSignup(payload, { email, details: { name: 'Made Up' } }, req())
const timed = async <T>(fn: () => Promise<T>) => {
  const start = performance.now()
  const value = await fn()
  return { value, ms: performance.now() - start }
}
const post = (email: string) =>
  handleEndpoints({
    config: payload.config,
    request: new Request('http://localhost/api/signup/request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, details: { name: 'Made Up' } }) }),
  })
const requestsFor = async (email: string) => (await payload.find({ collection: 'signup-requests' as never, where: { email: { equals: email } }, depth: 0, overrideAccess: true })).docs as Doc[]
const tokenFrom = (to: string) => decodeURIComponent(/token=([^\s]+)/.exec([...sent].reverse().find((m) => m.to === to && m.subject.startsWith('Confirm'))?.text ?? '')?.[1] ?? '')

let n = 0
const fresh = (kind: string) => `${kind}${++n}@example.com`
/** One address in each state a request can find it in. `mail` is what it should be sent. */
const OUTCOMES: Record<string, { mail: string[]; requests: number; make: () => Promise<string> }> = {
  new: { mail: ['Confirm your email to finish signing up'], requests: 1, make: async () => fresh('new') },
  'existing account': { mail: ['You already have an account'], requests: 0, make: () => account('active') },
  'waiting account': { mail: ['Your account request is already in'], requests: 0, make: () => account('pending') },
  'declined within retention': {
    mail: [],
    requests: 1,
    make: async () => {
      const email = fresh('declined')
      await payload.create({ collection: 'signup-requests' as never, data: { email, status: 'declined', decidedAt: new Date().toISOString(), details: { name: 'Made Up' } } as never, overrideAccess: true })
      return email
    },
  },
  'past the email limit': {
    mail: [],
    requests: 0,
    make: async () => (emailLimitReached = fresh('limited')),
  },
}
async function account(signupStatus: 'active' | 'pending') {
  const email = fresh(signupStatus)
  await payload.create({ collection: 'users', data: { email, password: 'their own password', signupStatus } as never, overrideAccess: true })
  return email
}

/** Everything written to the logger while `fn` runs, as deep as it goes (an error's message and properties included). */
async function logged(fn: () => Promise<unknown>) {
  const calls: unknown[][] = []
  const spies = (['error', 'warn', 'info'] as const).map((level) => vi.spyOn(payload.logger, level).mockImplementation(((...args: unknown[]) => void calls.push([level, ...args])) as never))
  try {
    await fn()
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  return { calls, text: inspect(calls, { depth: 20, showHidden: true, breakLength: Infinity }) }
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    key: 'answer',
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://site.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('signup-answer'), ensureIndexes: true }),
      email: (() => ({
        name: 'test',
        defaultFromAddress: 'noreply@example.com',
        defaultFromName: 'Test',
        sendEmail: async (m: { to: string; subject: string; text: string }) => {
          if (mailer === 'throws') throw leaky()
          if (mailer === 'slow') await sleep(SLOW)
          if (mailer === 'hangs') await new Promise<void>((resolve) => hung.push(resolve))
          sent.push({ to: m.to, subject: m.subject, text: m.text })
        },
      })) as never,
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'name', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [
        signupPlugin({
          fields: [{ name: 'name', type: 'text', required: true }],
          answerAfterMs: ANSWER,
          forceMode: 'approval',
          access: { manage: () => false },
          rateLimit: async (kind, key) => {
            if (broken === 'limiter') throw leaky()
            return !(kind === 'email' && key === emailLimitReached)
          },
          verifyHuman: async () => {
            if (broken === 'human') throw leaky()
            return true
          },
          checks: [
            async () => {
              if (checkDelay) await sleep(checkDelay)
              if (broken === 'check') throw leaky()
            },
          ],
          confirmChecks: [
            () => {
              if (broken === 'confirmCheck') throw leaky()
            },
          ],
        }),
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  options = payload.config.custom!.signup as ResolvedSignup
  await payload.create({ collection: 'users', data: { email: 'staff@example.com', password: 'staff password long' } as never, overrideAccess: true })
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

beforeEach(() => {
  mailer = 'instant'
  broken = null
  emailLimitReached = null
  checkDelay = 0
  options.waitUntil = undefined
})

afterEach(async () => {
  for (const release of hung.splice(0)) release()
  vi.restoreAllMocks()
  // Slow sends finish before the next test.
  if (mailer === 'slow') await sleep(SLOW)
})

describe('every request is answered after the same time', () => {
  it.each(['instant', 'slow', 'throws', 'hangs'] as const)(
    'for every outcome, when the mailer is %s',
    async (behaviour) => {
      const made: [string, string][] = []
      for (const [label, outcome] of Object.entries(OUTCOMES)) {
        const email = await outcome.make()
        made.push([label, email])
        mailer = behaviour
        const { value, ms } = await timed(() => ask(email))
        expect(value, label).toEqual({ ok: true, message: RECEIVED })
        expect(ms, label).toBeGreaterThanOrEqual(ANSWER)
        expect(ms, label).toBeLessThan(ANSWER + LATE)
      }
      // What's sent and stored is what it was: nothing for a waiting, declined or limited address.
      if (behaviour === 'slow') await sleep(SLOW)
      for (const release of hung.splice(0)) release()
      await sleep(20)
      for (const [label, email] of made) {
        const outcome = OUTCOMES[label]!
        expect(sent.filter((m) => m.to === email).map((m) => m.subject), label).toEqual(behaviour === 'throws' ? [] : outcome.mail)
        expect((await requestsFor(email)).length, label).toBe(outcome.requests)
      }
    },
    30_000,
  )

  it('gives the same status and body through the real endpoint, at the same time, with a slow mailer', async () => {
    const seen: string[] = []
    for (const [label, outcome] of Object.entries(OUTCOMES)) {
      const email = await outcome.make()
      mailer = 'slow'
      const { value: res, ms } = await timed(() => post(email))
      seen.push(`${res.status} ${await res.text()}`)
      expect(ms, label).toBeGreaterThanOrEqual(ANSWER)
      expect(ms, label).toBeLessThan(ANSWER + LATE)
    }
    expect(new Set(seen)).toEqual(new Set([`202 ${JSON.stringify({ ok: true, message: RECEIVED })}`]))
  })

  it('starts the time after the checks, so a slow check can’t use it up', async () => {
    checkDelay = ANSWER
    const { ms } = await timed(() => ask(fresh('slowcheck')))
    expect(ms).toBeGreaterThanOrEqual(ANSWER * 2)
  })

  it('holds a failure to save until the same time', async () => {
    vi.spyOn(payload.db, 'commitTransaction').mockRejectedValue(new Error('made-up database outage'))
    const { value, ms } = await timed(() => ask(fresh('fails')).then(() => 'taken', () => 'failed'))
    expect(value).toBe('failed')
    expect(ms).toBeGreaterThanOrEqual(ANSWER)
  })

  it('never answers as taken before the request is saved, even when saving is slower than the answer time', async () => {
    const commit = payload.db.commitTransaction.bind(payload.db)
    vi.spyOn(payload.db, 'commitTransaction').mockImplementation(async (id) => {
      await sleep(ANSWER + 300)
      await commit(id)
    })
    const email = fresh('slowsave')
    const { ms } = await timed(() => ask(email))
    expect(ms).toBeGreaterThanOrEqual(ANSWER + 300)
    expect(await requestsFor(email)).toHaveLength(1)
  })

  it('takes 2000 ms unless told otherwise, and refuses to start with a time out of bounds', () => {
    const start = (answerAfterMs?: unknown) =>
      signupPlugin({ access: { manage: () => false }, answerAfterMs: answerAfterMs as number })({ collections: [{ slug: 'users', auth: true, fields: [] }], admin: { user: 'users' } } as never) as Doc
    expect(start().custom.signup.answerAfterMs).toBe(2000)
    for (const ok of [500, 10_000]) expect(start(ok).custom.signup.answerAfterMs).toBe(ok)
    for (const bad of [0, 499, 10_001, 2000.5, Number.NaN, Number.POSITIVE_INFINITY, '2000']) expect(() => start(bad), String(bad)).toThrow(/answerAfterMs/)
  })
})

describe('work that outlives the answer', () => {
  it('is handed to waitUntil once for every request, whatever the outcome, and finishes only when the email has gone', async () => {
    const stillRunning = Symbol('still running')
    for (const [label, outcome] of Object.entries(OUTCOMES)) {
      const email = await outcome.make()
      const kept: Promise<unknown>[] = []
      options.waitUntil = (work) => void kept.push(work)
      mailer = 'slow'
      const { calls } = await logged(() => ask(email))
      expect(kept, label).toHaveLength(1)
      expect(calls, label).toEqual([])
      if (outcome.mail.length) expect(await Promise.race([kept[0], sleep(10).then(() => stillRunning)]), label).toBe(stillRunning)
      await kept[0]
      expect(sent.filter((m) => m.to === email).map((m) => m.subject), label).toEqual(outcome.mail)
    }
    mailer = 'instant'
  }, 30_000)

  it('never rejects, so a failed email or a failed save can’t become an unhandled error on the host', async () => {
    const kept: Promise<unknown>[] = []
    options.waitUntil = (work) => void kept.push(work)
    mailer = 'throws'
    await logged(() => ask(fresh('rejects')))
    vi.spyOn(payload.db, 'commitTransaction').mockRejectedValue(new Error('made-up database outage'))
    await ask(fresh('rejects')).catch(() => undefined)
    expect(kept).toHaveLength(2)
    await expect(Promise.all(kept)).resolves.toBeDefined()
  })

  it('still answers and sends when waitUntil throws, and logs it safely', async () => {
    options.waitUntil = () => {
      throw leaky()
    }
    const email = fresh('waitthrows')
    const { text } = await logged(async () => expect(await ask(email)).toEqual({ ok: true, message: RECEIVED }))
    expect(sent.filter((m) => m.to === email)).toHaveLength(1)
    expect(text).toContain('signup: waitUntil failed')
    expect(text).not.toMatch(LEAK)
  })

  it('without waitUntil, carries on after the answer, and says so in the log without naming anyone', async () => {
    const quick = await logged(() => ask(fresh('quick')))
    expect(quick.calls).toEqual([])
    const email = fresh('carrieson')
    mailer = 'slow'
    const { calls, text } = await logged(() => ask(email))
    expect(calls).toHaveLength(1)
    expect(text).toContain('set `waitUntil`')
    expect(text).not.toContain(email)
    await sleep(SLOW)
    expect(sent.filter((m) => m.to === email)).toHaveLength(1)
  })

  it('catches and safely logs an email that fails after the answer', async () => {
    const send = vi.spyOn(payload, 'sendEmail').mockImplementation((async () => {
      await sleep(ANSWER + 300)
      throw leaky()
    }) as never)
    const { text } = await logged(async () => {
      await ask(fresh('late'))
      await sleep(600)
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(text).toContain('signup: an email was not sent')
    expect(text).toContain('EENVELOPE')
    expect(text).not.toMatch(LEAK)
  })
})

describe('log lines carry an error’s name and code, never an address or a name', () => {
  /** The line with this message was logged, says the code, and carries nothing from the error. */
  const safely = async (msg: string, fn: () => Promise<unknown>) => {
    const { calls, text } = await logged(fn)
    expect(text, msg).not.toMatch(LEAK)
    const line = calls.find((c) => (c[1] as { msg?: string }).msg?.startsWith(msg))
    expect(line?.[1], msg).toMatchObject({ err: { name: 'Error', code: 'EENVELOPE' } })
    expect(Object.keys((line![1] as { err: object }).err).sort()).toEqual(['code', 'name'])
  }
  const endpoint = (path: string, method: string) => payload.config.endpoints!.find((e) => e.path === path && e.method === method)!

  it('when the settings can’t be read', async () => {
    vi.spyOn(payload, 'findGlobal').mockRejectedValue(leaky())
    await safely('signup: settings not readable', () => endpoint('/signup/mode', 'get').handler({ payload: { ...payload, config: { ...payload.config, custom: { signup: { ...options, forceMode: null } } }, findGlobal: payload.findGlobal, logger: payload.logger } } as never) as Promise<unknown>)
  })

  it.each([
    ['limiter', 'signup: rate limit (site) not checked'],
    ['human', 'signup: the human check failed'],
    ['check', 'signup: a site check failed'],
  ] as const)('when the %s breaks', async (which, msg) => {
    broken = which
    await safely(msg, () => ask('kid@example.test').catch(() => undefined))
  })

  it('when a confirm check breaks', async () => {
    const email = fresh('confirm')
    await ask(email)
    broken = 'confirmCheck'
    await safely('signup: a confirm check failed', () => verifySignup(payload, { token: tokenFrom(email), password: 'correct horse battery' }, req()).catch(() => undefined))
  })

  it('when an email isn’t sent', async () => {
    mailer = 'throws'
    await safely('signup: an email was not sent', () => ask(fresh('unsent')))
  })

  it('when other work after a request fails, here reading a link setting', async () => {
    const was = options.urls
    options.urls = {
      get signIn(): string {
        throw leaky()
      },
    }
    try {
      await safely('signup: work after a request failed', async () => expect(await ask(fresh('badlink'))).toEqual({ ok: true, message: RECEIVED }))
    } finally {
      options.urls = was
    }
  })

  it('when a request fails at the endpoint', async () => {
    vi.spyOn(payload.db, 'beginTransaction').mockRejectedValue(leaky())
    // The handler itself, on this instance: the route helper above answers from one of its own.
    const body = { email: fresh('boom'), details: { name: 'Made Up' } }
    await safely('signup: request failed', async () => {
      const res = (await endpoint('/signup/request', 'post').handler({ payload, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body } as never)) as Response
      expect(res.status).toBe(500)
    })
  })

  it('when the confirm page can’t read the request, opening it or after a mismatch', async () => {
    const token = 'x'.repeat(43)
    vi.spyOn(payload, 'find').mockRejectedValue(leaky())
    await safely('signup: request not readable', () => endpoint('/signup/verify', 'get').handler({ payload, headers: new Headers(), url: `https://site.example.com/api/signup/verify?token=${token}` } as never) as Promise<unknown>)
    const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' })
    const body = new URLSearchParams({ token, password: 'first long password', confirm: 'other long password' }).toString()
    await safely('signup: request not readable', () => endpoint('/signup/verify', 'post').handler({ payload, headers, formData: () => new Request('http://x', { method: 'POST', headers, body }).formData() } as never) as Promise<unknown>)
  })

  it('when the built-in limiter can’t remove a refused try, which still refuses', async () => {
    const was = { rateLimit: options.rateLimit, site: options.limits.site }
    options.rateLimit = undefined
    options.limits.site = 0
    vi.spyOn(payload, 'delete').mockRejectedValue(leaky())
    try {
      await safely('signup: a refused try (site) was not removed', async () => await expect(ask(fresh('kept'))).rejects.toMatchObject({ code: 'busy' }))
    } finally {
      options.rateLimit = was.rateLimit
      options.limits.site = was.site
    }
  })

  it('repeats only listed names and codes, even when others look like them', () => {
    expect(safeError({ name: 'KidExample', code: 'KIDEXAMPLE' })).toEqual({ name: 'Error' })
    expect(safeError({ name: 'KidExample', code: 'ECONNREFUSED' })).toEqual({ name: 'Error' })
    expect(safeError({ name: 'Error', code: 'KID_EXAMPLE' })).toEqual({ name: 'Error' })
    expect(safeError({ name: 'TypeError', code: 201503 })).toEqual({ name: 'TypeError' })
    expect(safeError({ name: 'MongoServerError', code: '11000' })).toEqual({ name: 'MongoServerError' })
    expect(safeError({ code: 'ECONNREFUSED' })).toEqual({ name: 'Error' })
    expect(safeError({ name: 'Error', code: 'ECONNREFUSED' })).toEqual({ name: 'Error', code: 'ECONNREFUSED' })
  })

  it('keeps only a name and a code that look like ones', () => {
    expect(safeError(leaky())).toEqual({ name: 'Error', code: 'EENVELOPE' })
    expect(safeError({ name: 'MongoServerError', code: 11000, keyValue: { email: 'kid@example.test' } })).toEqual({ name: 'MongoServerError', code: 11000 })
    expect(safeError({ name: 'kid@example.test', code: 'kid@example.test' })).toEqual({ name: 'Error' })
    expect(safeError({ name: 'Kid Example', code: 'Kid Example' })).toEqual({ name: 'Error' })
    expect(safeError({ name: 'TypeError', code: { email: 'kid@example.test' } })).toEqual({ name: 'TypeError' })
    for (const odd of ['kid@example.test', null, undefined, 5]) expect(safeError(odd)).toEqual({ name: 'Error' })
    expect(safeError({
      get name(): string {
        throw new Error('made-up')
      },
    })).toEqual({ name: 'Error' })
  })
})
