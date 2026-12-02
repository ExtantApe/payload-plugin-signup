import { readFileSync } from 'node:fs'

import { afterEach, describe, expect, it } from 'vitest'

import { isManager } from '../src/access.js'
import { localPath } from '../src/util.js'
import {
  recentFailureCount,
  readSignupRequest,
  recordSignInFailure,
  resendSignup,
  signupPlugin,
  submitSignup,
  verifySignup,
  type EmailContext,
  type SignupPluginOptions,
} from '../src/index.js'
import { fresh, from, PW, requestsOf, startSite, tokenFrom, usersOf, type Doc, type Site } from './support.js'

// Made-up people at example.com, on a throwaway in-memory database. Every site started here is stopped after its test.
let sites: Site[] = []
const start = async (...args: Parameters<typeof startSite>) => {
  const site = await startSite(...args)
  sites.push(site)
  return site
}
afterEach(async () => {
  for (const site of sites) await site.stop()
  sites = []
})

const ask = (site: Site, email: string, extra: Doc = {}) => submitSignup(site.payload, { email, details: { name: 'Made Up' }, ...extra }, from())
const confirm = (site: Site, email: string) => verifySignup(site.payload, { token: tokenFrom(site.mail, email), password: PW }, from())
const settle = () => new Promise((r) => setTimeout(r, 300))
const subjects = (site: Site, to: string) => site.mail.filter((m) => m.to === to).map((m) => m.subject)

describe('afterConfirm (item 1)', () => {
  it('gives the path the site chose, with the user and status', async () => {
    const seen: Doc[] = []
    const site = await start('after-ok', {
      afterConfirm: ({ user, status }) => (seen.push({ email: user.email, status, hasHash: 'hash' in user || 'salt' in user }), '/welcome?from=email#top'),
    }, { mode: 'open' })
    const email = fresh()
    await ask(site, email)
    const out = await confirm(site, email)
    expect(out).toMatchObject({ status: 'active', next: '/welcome?from=email#top' })
    expect(seen).toEqual([{ email, status: 'active', hasHash: false }])
  })

  it('is told "pending" in approval mode', async () => {
    let status = ''
    const site = await start('after-pending', { afterConfirm: (a) => ((status = a.status), '/thanks') })
    const email = fresh()
    await ask(site, email)
    expect(await confirm(site, email)).toMatchObject({ status: 'pending', next: '/thanks' })
    expect(status).toBe('pending')
  })

  it('drops anything that is not a same-site path, and a throw, without failing the confirm', async () => {
    const answers: unknown[] = ['//evil.example.com', 'https://evil.example.com/x', '/\\evil.example.com', 'javascript:alert(1)', '', ' /x', '/a b', '/x\ny', null, undefined, 5, 'THROW']
    let i = 0
    const site = await start('after-bad', {
      afterConfirm: () => {
        const a = answers[i++]
        if (a === 'THROW') throw new Error('made up failure')
        return a as never
      },
    }, { mode: 'open' })
    for (let k = 0; k < answers.length; k++) {
      const email = fresh()
      await ask(site, email)
      const out = await confirm(site, email)
      expect(out.status).toBe('active')
      expect(out.next).toBeUndefined()
      expect((await usersOf(site.payload, email)).length).toBe(1)
    }
  })

  it('does not put the address or the value in the log', async () => {
    const lines: string[] = []
    const site = await start('after-log', { afterConfirm: () => '//evil.example.com' }, { mode: 'open' })
    const real = site.payload.logger
    for (const level of ['warn', 'error'] as const) {
      const old = real[level].bind(real)
      real[level] = ((x: unknown) => (lines.push(JSON.stringify(x)), old(x as never))) as never
    }
    const email = fresh()
    await ask(site, email)
    await confirm(site, email)
    const text = lines.join('\n')
    expect(text).toContain('afterConfirm')
    expect(text).not.toContain(email)
    expect(text).not.toContain('evil')
  })

  it('localPath accepts relative paths only', () => {
    expect(localPath('/a/b?c=1#d')).toBe('/a/b?c=1#d')
    for (const bad of ['//x', '/\\x', 'x', 'http://x', '/%2F%2F', '', '/ ', `/${'a'.repeat(2048)}`, '/\t', 3, null]) {
      if (bad === '/%2F%2F') expect(localPath(bad)).toBe('/%2F%2F')
      else expect(localPath(bad as never)).toBeNull()
    }
  })
})

describe('holdAddress (item 2)', () => {
  const same = async (site: Site, held: string, free: string) => {
    const a = await ask(site, held)
    const b = await ask(site, free)
    expect(a).toEqual(b)
    await settle()
  }

  it('answers the same, sends nothing and stores nothing for a held address', async () => {
    const site = await start('hold-same', { holdAddress: (e) => e.startsWith('held') })
    const held = 'held1@example.com'
    const free = fresh()
    await same(site, held, free)
    expect(site.mail.filter((m) => m.to === held)).toEqual([])
    expect(await requestsOf(site.payload, held)).toEqual([])
    expect(subjects(site, free).length).toBe(1)
  })

  it.each([
    ['a string', () => 'true' as never],
    ['undefined', () => undefined as never],
    ['a number', () => 0 as never],
    ['a throw', () => { throw new Error('made up failure') }],
    ['true', () => true],
  ])('holds when it answers %s', async (_n, hold) => {
    const site = await start('hold-odd', { holdAddress: hold })
    const email = fresh()
    await ask(site, email)
    await settle()
    expect(site.mail.length).toBe(0)
    expect(await requestsOf(site.payload, email)).toEqual([])
  })

  it('lets an address through only on an exact false, and is given the scope and the address', async () => {
    const seen: unknown[] = []
    const site = await start('hold-false', { holdAddress: (e, a) => (seen.push([e, a.scope]), false) })
    const email = fresh()
    await ask(site, email)
    await settle()
    expect(seen).toEqual([[email, null]])
    expect(subjects(site, email).length).toBe(1)
  })

  it('does not look up a held address as one that has an account', async () => {
    const site = await start('hold-account', { holdAddress: (e) => e === 'staff@example.com' })
    await ask(site, 'staff@example.com')
    await settle()
    expect(site.mail.length).toBe(0)
  })

  it('at confirm, answers like an expired link and drops the request and the account', async () => {
    let held = false
    const site = await start('hold-confirm', { holdAddress: () => held }, { mode: 'open' })
    const email = fresh()
    await ask(site, email)
    held = true
    const token = tokenFrom(site.mail, email)
    await expect(verifySignup(site.payload, { token, password: PW }, from())).rejects.toMatchObject({ code: 'badLink' })
    expect(await requestsOf(site.payload, email)).toEqual([])
    expect(await usersOf(site.payload, email)).toEqual([])
    // The same answer as a link that never existed.
    await expect(verifySignup(site.payload, { token: 'nope', password: PW }, from())).rejects.toMatchObject({ code: 'badLink' })
  })

  it('at the read, answers a held link exactly like an unknown one, shows no details and deletes nothing', async () => {
    let held = false
    const site = await start('hold-read', { holdAddress: () => held, confirmShows: ['name'] } as never)
    const email = fresh()
    await ask(site, email)
    const token = tokenFrom(site.mail, email)
    expect(await readSignupRequest(site.payload, { token }, from())).toMatchObject({ email })
    held = true
    const heldError = await readSignupRequest(site.payload, { token }, from()).catch((e: unknown) => e)
    const unknownError = await readSignupRequest(site.payload, { token: 'x'.repeat(40) }, from()).catch((e: unknown) => e)
    expect(heldError).toMatchObject({ code: 'badLink', status: unknownError && (unknownError as { status: number }).status })
    expect((heldError as Error).message).toBe((unknownError as Error).message)
    expect((await requestsOf(site.payload, email)).length).toBe(1)
    held = false
    expect(await readSignupRequest(site.payload, { token }, from())).toMatchObject({ email })
  })
})

describe('resendSignup (item 3)', () => {
  it('replaces the link, stops the old one, and sends the email once', async () => {
    const hours: number[] = []
    const site = await start('resend-ok', { linkHours: 6, emails: { verify: ({ hours: h, url }: { hours: number; url: string }) => (hours.push(h), { subject: 'Confirm it', text: url }) } as never })
    const email = fresh()
    await ask(site, email)
    const old = tokenFrom(site.mail, email)
    const [request] = await requestsOf(site.payload, email)
    const out = await resendSignup(site.payload, request!.id, from())
    expect(out).toEqual({ ok: true, message: 'A new link is on its way.' })
    await settle()
    expect(subjects(site, email).length).toBe(2)
    expect(hours).toEqual([6, 6])
    const fresher = tokenFrom(site.mail, email)
    expect(fresher).not.toBe(old)
    await expect(verifySignup(site.payload, { token: old, password: PW }, from())).rejects.toMatchObject({ code: 'badLink' })
    expect(await confirm(site, email)).toMatchObject({ status: 'pending' })
  })

  it('gives 409 notUnverified for every other status and changes nothing', async () => {
    const site = await start('resend-409', {})
    const email = fresh()
    await ask(site, email)
    await confirm(site, email)
    const [request] = await requestsOf(site.payload, email)
    for (const status of ['pending', 'approved', 'declined']) {
      await site.payload.update({ collection: 'signup-requests' as never, id: request!.id, data: { status } as never, overrideAccess: true, context: { signupInternal: true } })
      await expect(resendSignup(site.payload, request!.id, from())).rejects.toMatchObject({ code: 'notUnverified', status: 409 })
    }
    await settle()
    expect(subjects(site, email).length).toBe(2)
  })

  it('refuses in closed and invite-only modes, as a request does', async () => {
    const site = await start('resend-mode', {})
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    for (const mode of ['closed', 'invite-only']) {
      await site.payload.updateGlobal({ slug: 'signup-settings' as never, data: { mode } as never, overrideAccess: true })
      await expect(resendSignup(site.payload, request!.id, from())).rejects.toMatchObject({ status: 403 })
    }
  })

  it('counts against the three emails an hour: the fourth sends nothing', async () => {
    const site = await start('resend-limit', { rateLimit: undefined })
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    await resendSignup(site.payload, request!.id, from())
    const third = await resendSignup(site.payload, request!.id, from())
    expect(third.message).toBe('A new link is on its way.')
    const fourth = await resendSignup(site.payload, request!.id, from())
    expect(fourth.message).toMatch(/^Not sent: too many sign-up emails/)
    await settle()
    expect(subjects(site, email).length).toBe(3)
  })

  it('refuses when the limiter throws', async () => {
    let broken = false
    const site = await start('resend-broken', { rateLimit: async () => { if (broken) throw new Error('made up failure'); return true } })
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    broken = true
    await expect(resendSignup(site.payload, request!.id, from())).rejects.toBeTruthy()
    await settle()
    expect(subjects(site, email).length).toBe(1)
  })

  it('tells staff why when the address is held, has an account, or was declined, and changes no link', async () => {
    let held = false
    const site = await start('resend-reasons', { holdAddress: () => held })
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    const before = request!.tokenHash

    held = true
    expect((await resendSignup(site.payload, request!.id, from())).message).toBe('Not sent: this address is held.')
    held = false

    await site.payload.create({ collection: 'users', data: { email, password: PW, name: 'Other' } as never, overrideAccess: true, context: { signupInternal: true } })
    expect((await resendSignup(site.payload, request!.id, from())).message).toBe('Not sent: this address already has an account (they were told).')
    await settle()
    expect(subjects(site, email)).toEqual(['Confirm your email to finish signing up', 'You already have an account'])
    const [after] = await requestsOf(site.payload, email)
    expect(after!.tokenHash).toBe(before)
  })

  it('gives 409 and sends nothing when a repeat sign-up moves the request to another site while the resend runs', async () => {
    let racing = false
    let siteName = 'site-a'
    let target: string | number | undefined
    const s = await start('resend-race', {
      scopeField: 'site',
      scopeFor: () => siteName,
      holdAddress: async (_e, { payload }) => {
        // Runs between the resend's first read and its transaction: the open request changes site in place.
        if (racing) await payload.update({ collection: 'signup-requests' as never, id: target!, data: { site: 'site-b' } as never, overrideAccess: true, context: { signupInternal: true } })
        return false
      },
    }, {
      config: (config) => ({
        ...config,
        collections: (config.collections ?? []).map((c) => (c.slug === 'signup-requests' ? { ...c, fields: [...c.fields, { name: 'site', type: 'text' as const, index: true }] } : c)),
      }),
    })
    const email = fresh()
    await ask(s, email)
    const [request] = await requestsOf(s.payload, email)
    target = request!.id as string | number
    const before = request!.tokenHash
    racing = true
    await expect(resendSignup(s.payload, request!.id, from())).rejects.toMatchObject({ code: 'notUnverified', status: 409 })
    racing = false
    await settle()
    expect(subjects(s, email).length).toBe(1)
    expect((await requestsOf(s.payload, email))[0]!.tokenHash).toBe(before)
  })

  it('takes at least answerAfterMs and calls waitUntil once', async () => {
    const kept: Promise<unknown>[] = []
    const site = await start('resend-time', { waitUntil: (w) => void kept.push(w) })
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    kept.length = 0
    const t = performance.now()
    await resendSignup(site.payload, request!.id, from())
    expect(performance.now() - t).toBeGreaterThanOrEqual(480)
    expect(kept.length).toBe(1)
    await Promise.all(kept)
  })

  it('a link past linkHours gives badLink, and a resend after that works', async () => {
    const site = await start('resend-expiry', {})
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    await site.payload.update({ collection: 'signup-requests' as never, id: request!.id, data: { tokenExpires: new Date(Date.now() - 1000).toISOString() } as never, overrideAccess: true, context: { signupInternal: true } })
    await expect(confirm(site, email)).rejects.toMatchObject({ code: 'badLink' })
    await resendSignup(site.payload, request!.id, from())
    await settle()
    expect(await confirm(site, email)).toMatchObject({ status: 'pending' })
  })

  it('an unknown id is 404', async () => {
    const site = await start('resend-404', {})
    await expect(resendSignup(site.payload, '64b000000000000000000000', from())).rejects.toMatchObject({ code: 'notFound', status: 404 })
  })
})

describe('the resend endpoint', () => {
  const call = async (site: Site, id: unknown, user: Doc | null) => {
    const endpoint = (site.payload.config.endpoints ?? []).find((e) => e.path === '/signup/resend' && e.method === 'post')!
    const req = {
      payload: site.payload,
      user: user ? { ...user, collection: 'users' } : null,
      headers: new Headers({ 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' }),
      json: async () => ({ id }),
      t: (k: string) => k,
    } as never
    const res = await endpoint.handler(req)
    return { status: res.status, body: (await res.json()) as Doc }
  }

  it('is listed once as POST /signup/resend', async () => {
    const site = await start('endpoint-list', {})
    expect((site.payload.config.endpoints ?? []).filter((e) => e.path === '/signup/resend').map((e) => e.method)).toEqual(['post'])
  })

  it.each([
    ['no manager rule passes', () => false],
    ['it answers 1', () => 1 as never],
    ['it throws', () => { throw new Error('made up failure') }],
  ])('refuses with 403 when %s', async (_n, manage) => {
    const site = await start('endpoint-403', { access: { manage: manage as never } })
    const [staff] = await usersOf(site.payload, 'staff@example.com')
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    expect((await call(site, request!.id, staff!)).status).toBe(403)
    expect((await call(site, request!.id, null)).status).toBe(403)
    await settle()
    expect(subjects(site, email).length).toBe(1)
  })

  it('answers 202 for a manager, and 404 alike for an unknown id and a request the manager cannot read', async () => {
    const site = await start('endpoint-ok', { access: { manage: (() => true) as never } }, {
      config: (config) => ({
        ...config,
        collections: (config.collections ?? []).map((c) => (c.slug === 'signup-requests' ? { ...c, access: { ...c.access, read: ({ req }: { req: { user?: Doc | null } }) => req.user?.email === 'nobody@example.com' } } : c)),
      }),
    })
    const [staff] = await usersOf(site.payload, 'staff@example.com')
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    const hidden = await call(site, request!.id, staff!)
    const unknown = await call(site, '64b000000000000000000000', staff!)
    expect(hidden.status).toBe(404)
    expect(hidden).toEqual(unknown)
  })

  it('sends for a manager who can read the request', async () => {
    const site = await start('endpoint-send', { access: { manage: (() => true) as never } })
    const [staff] = await usersOf(site.payload, 'staff@example.com')
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    const out = await call(site, request!.id, staff!)
    expect(out.status).toBe(202)
    expect(out.body.message).toBe('A new link is on its way.')
  })

  it('takes JSON only: a form post is refused with 415 before anything is read or sent', async () => {
    const site = await start('endpoint-json', { access: { manage: (() => true) as never } })
    const [staff] = await usersOf(site.payload, 'staff@example.com')
    const email = fresh()
    await ask(site, email)
    const [request] = await requestsOf(site.payload, email)
    const endpoint = (site.payload.config.endpoints ?? []).find((e) => e.path === '/signup/resend' && e.method === 'post')!
    for (const type of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain', '']) {
      const res = await endpoint.handler({
        payload: site.payload,
        user: { ...staff, collection: 'users' },
        headers: new Headers(type ? { 'content-type': type } : {}),
        formData: async () => new URLSearchParams({ id: String(request!.id) }),
        json: async () => ({ id: request!.id }),
        t: (k: string) => k,
      } as never)
      expect(res.status).toBe(415)
    }
    await settle()
    expect(subjects(site, email).length).toBe(1)
    expect((await call(site, request!.id, staff!)).status).toBe(202)
  })

  it('a missing or odd id is 404 and sends nothing', async () => {
    const site = await start('endpoint-odd', { access: { manage: (() => true) as never } })
    const [staff] = await usersOf(site.payload, 'staff@example.com')
    for (const id of [undefined, '', { $ne: null }, ['a']]) expect((await call(site, id, staff!)).status).toBe(404)
  })

  it('isManager still refuses a signed-out request', async () => {
    expect(await isManager({ manage: (() => true) as never }, { req: {} as never })).toBe(false)
  })
})

describe('locale and scope in emails and notices (item 4)', () => {
  const localization = { locales: ['en', 'fr'], defaultLocale: 'en' }

  it('stores a known locale and null for one outside the lists', async () => {
    const site = await start('locale-store', {}, { localization })
    const a = fresh()
    const b = fresh()
    await submitSignup(site.payload, { email: a, details: { name: 'A' } }, { ...from(), locale: 'fr' } as never)
    await submitSignup(site.payload, { email: b, details: { name: 'B' } }, { ...from('203.0.113.8'), locale: 'xx-evil' } as never)
    expect((await requestsOf(site.payload, a))[0]!.locale).toBe('fr')
    expect((await requestsOf(site.payload, b))[0]!.locale).toBeNull()
  })

  it('hands the stored locale to the verify, pending and staff notice, not the confirming visitor\'s', async () => {
    const seen: Record<string, EmailContext[]> = { verify: [], pending: [], staff: [] }
    const site = await start('locale-emails', {
      notifyStaff: ['staff@example.com'],
      emails: {
        verify: (c: EmailContext & { url: string; hours: number }) => (seen.verify!.push(c), { subject: 'Confirm it', text: c.url }),
        pending: (c: EmailContext) => (seen.pending!.push(c), { subject: 'Pending', text: 'x' }),
        staffNotice: (c: EmailContext & { locale: string | null }) => (seen.staff!.push(c), { subject: 'Staff', text: 'x' }),
      } as never,
    }, { localization })
    const email = fresh()
    await submitSignup(site.payload, { email, details: { name: 'A' } }, { ...from(), locale: 'fr' } as never)
    await verifySignup(site.payload, { token: tokenFrom(site.mail, email), password: PW }, { ...from(), locale: 'en' } as never)
    await settle()
    expect(seen.verify!.map((c) => c.locale)).toEqual(['fr'])
    expect(seen.pending!.map((c) => c.locale)).toEqual(['fr'])
    expect(seen.staff!.map((c) => c.locale)).toEqual(['fr'])
  })

  it('without localization, locale is the admin language', async () => {
    const seen: unknown[] = []
    const site = await start('locale-none', { emails: { verify: (c: EmailContext & { url: string }) => (seen.push([c.locale, c.scope]), { subject: 'Confirm it', text: c.url }) } as never })
    await ask(site, fresh())
    await settle()
    expect(seen).toEqual([['en', null]])
  })

  it('onApprove gets the site (scope), and the approved email gets locale and scope', async () => {
    const approved: unknown[] = []
    const emailed: unknown[] = []
    const site = await start('scope-approve', {
      onApprove: ({ scope }) => void approved.push(scope),
      emails: { approved: (c: EmailContext & { signInURL: string }) => (emailed.push([c.locale, c.scope]), { subject: 'In', text: c.signInURL }) } as never,
    }, { localization })
    const email = fresh()
    await submitSignup(site.payload, { email, details: { name: 'A' } }, { ...from(), locale: 'fr' } as never)
    await confirm(site, email)
    const [request] = await requestsOf(site.payload, email)
    await site.payload.update({ collection: 'signup-requests' as never, id: request!.id, data: { status: 'approved' } as never, overrideAccess: true })
    await settle()
    expect(approved).toEqual([null])
    expect(emailed).toEqual([['fr', null]])
  })

  it('open sign-up: onApprove still gets the site and is run at once', async () => {
    const approved: unknown[] = []
    const site = await start('scope-open', { autoApprove: () => true, onApprove: ({ scope }) => void approved.push(scope) }, { mode: 'open' })
    const email = fresh()
    await ask(site, email)
    await confirm(site, email)
    expect(approved).toEqual([null])
  })
})

describe('linkHours (item 5)', () => {
  it('sets tokenExpires from linkHours, and verifyHours still works', async () => {
    const a = await start('hours-a', { linkHours: 2 })
    const e1 = fresh()
    await ask(a, e1)
    const left = new Date((await requestsOf(a.payload, e1))[0]!.tokenExpires as string).getTime() - Date.now()
    expect(left).toBeGreaterThan(1.9 * 3_600_000)
    expect(left).toBeLessThanOrEqual(2 * 3_600_000)
    await a.stop()
    sites = []
    const b = await start('hours-b', { verifyHours: 3 })
    const e2 = fresh()
    await ask(b, e2)
    const left2 = new Date((await requestsOf(b.payload, e2))[0]!.tokenExpires as string).getTime() - Date.now()
    expect(left2).toBeGreaterThan(2.9 * 3_600_000)
  })

  it('refuses a bad value, or two names that differ, at startup', async () => {
    for (const options of [{ linkHours: 0 }, { linkHours: 169 }, { linkHours: 1.5 }, { linkHours: 2, verifyHours: 3 }] as Partial<SignupPluginOptions>[]) {
      expect(() =>
        signupPlugin({ access: { manage: (() => false) as never }, ...options })({ collections: [{ slug: 'users', auth: true, fields: [] }], secret: 'x' } as never),
      ).toThrow(/linkHours|verifyHours/)
    }
  })
})

describe('a waiting account (item 8)', () => {
  it('gets the existing-account email with status pending, and nothing else changes', async () => {
    const seen: unknown[] = []
    const site = await start('waiting', { emails: { alreadyHasAccount: (c: EmailContext & { account: { status: string } }) => (seen.push(c.account.status), { subject: 'Have one', text: 'x' }) } as never })
    const email = fresh()
    await ask(site, email)
    await confirm(site, email)
    const before = await usersOf(site.payload, email)
    await ask(site, email)
    await settle()
    expect(seen).toEqual(['pending'])
    expect(await usersOf(site.payload, email)).toHaveLength(1)
    expect((await usersOf(site.payload, email))[0]!.id).toBe(before[0]!.id)
  })

  it('the default email for a waiting account says the request is waiting and gives no sign-in link', async () => {
    const site = await start('waiting-default', {})
    const email = fresh()
    await ask(site, email)
    await confirm(site, email)
    await ask(site, email)
    await settle()
    const m = site.mail.filter((x) => x.to === email).at(-1)!
    expect(m.subject).toBe('Your account request is already in')
    expect(m.text).not.toMatch(/https?:/)
  })

  it('answers the form the same for a waiting account, an active one and a new address', async () => {
    const site = await start('waiting-same', {})
    const w = fresh()
    await ask(site, w)
    await confirm(site, w)
    const a = await ask(site, w)
    const b = await ask(site, 'staff@example.com')
    const c = await ask(site, fresh())
    expect(a).toEqual(b)
    expect(b).toEqual(c)
  })
})

describe('recentFailureCount (item 9)', () => {
  it('counts failures for the typed address since a time, the same with or without an account', async () => {
    const site = await start('failures', { signInHelp: true })
    const t = Date.now()
    // Mixed case, built here so the file holds only lowercase addresses.
    const mixed = 'staff@example.com'.replace(/^./, (c) => c.toUpperCase()).replace('example', 'Example')
    for (let i = 0; i < 2; i++) await recordSignInFailure(site.payload, mixed)
    for (let i = 0; i < 2; i++) await recordSignInFailure(site.payload, 'nobody@example.com')
    expect(await recentFailureCount(site.payload, ' staff@example.com ', t - 1000)).toBe(2)
    expect(await recentFailureCount(site.payload, 'nobody@example.com', t - 1000)).toBe(2)
    expect(await recentFailureCount(site.payload, 'nobody@example.com', Date.now())).toBe(0)
    expect(await recentFailureCount(site.payload, 'other@example.com', 0)).toBe(0)
    expect(await recentFailureCount(site.payload, '', 0)).toBe(0)
    expect(await recentFailureCount(site.payload, 42, 0)).toBe(0)
  })

  it('throws a plain error for a time in the future or not finite, and when sign-in help is off', async () => {
    const on = await start('failures-bad', { signInHelp: true })
    for (const since of [Date.now() + 60_000, NaN, Infinity, '1' as never]) await expect(recentFailureCount(on.payload, 'a@example.com', since)).rejects.toThrow(/sinceMs/)
    const off = await start('failures-off', {})
    await expect(recentFailureCount(off.payload, 'a@example.com', 0)).rejects.toThrow(/sign-in help is off/)
  })

  it('clamps to the 7 days the records are kept', async () => {
    const site = await start('failures-clamp', { signInHelp: true })
    await recordSignInFailure(site.payload, 'a@example.com', new Date(Date.now() - 8 * 86_400_000))
    expect(await recentFailureCount(site.payload, 'a@example.com', 0)).toBe(0)
  })

  it('is not used by any endpoint, collection or the plugin, so no visitor can ask it', () => {
    for (const file of ['src/endpoints.ts', 'src/collections.ts', 'src/plugin.ts']) expect(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')).not.toContain('recentFailureCount')
  })
})

describe('two checks that need no new option', () => {
  it('Local API user creation keeps working once users exist, and a signed-out REST create is still refused', async () => {
    const site = await start('local-create', {})
    const made = await site.payload.create({ collection: 'users', data: { email: fresh(), password: PW, name: 'Made Up' } as never, overrideAccess: true })
    expect((made as Doc).signupStatus).toBe('active')
    const viaReq = await site.payload.create({ collection: 'users', data: { email: fresh(), password: PW, name: 'Made Up' } as never, overrideAccess: true, req: { payloadAPI: 'local' } as never })
    expect((viaReq as Doc).signupStatus).toBe('active')
    const rest = (await usersOf(site.payload, 'staff@example.com'))[0]!
    expect(rest).toBeTruthy()
    const endpoint = (site.payload.config.collections.find((c) => c.slug === 'users')?.hooks?.beforeOperation ?? [])[0]!
    await expect(
      endpoint({ args: {}, operation: 'create', req: { payload: site.payload, payloadAPI: 'REST', user: null, t: (k: string) => k } as never, context: {} } as never),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('open sign-up hands onApprove the stored site, and a link opened under another site is a bad link', async () => {
    const calls: Doc[] = []
    let site = 'site-a'
    const s = await start('scope-open-site', {
      scopeField: 'site',
      scopeFor: () => site,
      autoApprove: undefined,
      onApprove: (a) => void calls.push({ scope: a.scope, stored: a.request.site, signupStatus: a.user.signupStatus }),
    }, {
      mode: 'open',
      config: (config) => ({
        ...config,
        collections: (config.collections ?? []).map((c) => (c.slug === 'signup-requests' ? { ...c, fields: [...c.fields, { name: 'site', type: 'text' as const, index: true }] } : c)),
      }),
    })
    const email = fresh()
    await ask(s, email)
    site = 'site-b'
    await expect(confirm(s, email)).rejects.toMatchObject({ code: 'badLink' })
    expect(calls).toEqual([])
    site = 'site-a'
    await confirm(s, email)
    expect(calls).toEqual([{ scope: 'site-a', stored: 'site-a', signupStatus: 'active' }])
  })
})
