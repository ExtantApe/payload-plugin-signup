import type { Config, Endpoint, PayloadRequest } from 'payload'
import { describe, expect, it, vi } from 'vitest'

import * as flow from '../src/flow.js'
import { signupPlugin, type SignupPluginOptions } from '../src/index.js'
import { from, PW } from './support.js'

async function verifyPage(options: Partial<SignupPluginOptions> = {}, form?: Record<string, string>) {
  const config = await signupPlugin({ access: { manage: () => false }, ...options })({
    collections: [{ slug: 'users', auth: true, fields: [] }],
    routes: { api: '/api' },
  } as unknown as Config)
  const endpoint = (config.endpoints as Endpoint[]).find(
    (e) => e.path === '/signup/verify' && e.method === (form ? 'post' : 'get'),
  )!
  const request = new Request('https://site.example.com/api/signup/verify', {
    headers: from().headers,
    ...(form && { method: 'POST', body: new URLSearchParams(form) }),
  })
  return endpoint.handler(Object.assign(request, { payload: { config }, payloadAPI: 'REST' }) as unknown as PayloadRequest)
}

const pageTheme = {
  light: { background: '#F0EEDD', text: '#112233', accent: '#ABC', muted: '#999999' },
  dark: { background: '#101010', text: '#eeeeee', accent: '#77aa99' },
}

describe('standalone page theme', () => {
  it('preserves every byte of the default page for an expired link', async () => {
    const response = await verifyPage()
    expect(response.status).toBe(400)
    expect(await response.text()).toBe(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>That didn&#39;t work</title>' +
      '<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:0;background:#1a4d2e;color:#fff;cursor:pointer}button:focus-visible,input:focus-visible{outline:3px solid #f2a900;outline-offset:2px}dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}dt{font-weight:600}dd{margin:0}input{font:inherit;padding:.5rem;width:100%;max-width:20rem;box-sizing:border-box}.error{color:#b00020;font-weight:600}@media (prefers-color-scheme:dark){.error{color:#ff8a80}}@media (prefers-color-scheme:dark){body{background:#121212;color:#eee}}</style>' +
      '</head><body><main><h1>That didn&#39;t work</h1><p>This link has expired or was already used. You can ask again from the sign-up page.</p></main></body></html>',
    )
  })

  it('sets light and dark variables and uses them for the page controls', async () => {
    const html = await (await verifyPage({ pageTheme })).text()
    expect(html).toContain(':root{color-scheme:light dark;--bg:#F0EEDD;--ink:#112233;--accent:#ABC}')
    expect(html).toContain('@media (prefers-color-scheme: dark){:root{--bg:#101010;--ink:#eeeeee;--accent:#77aa99}}')
    expect(html).toContain('color:var(--ink);background:var(--bg)')
    expect(html).toContain('background:var(--accent);border-color:var(--accent);color:var(--bg)')
    expect(html).toContain('outline:3px solid var(--ink)')
    expect(html).not.toContain('#999999')
  })

  it.each(['</style><script>', 'red', 'rgb(1,2,3)', '#abc;}body{display:none', 42, 'a'.repeat(10_000)])(
    'uses fixed colors for invalid values (case %#)',
    async (value) => {
      const color = value as string
      const html = await (await verifyPage({ pageTheme: {
        light: { background: color, text: color, accent: color },
        dark: { background: color, text: color, accent: color },
      } })).text()
      expect(html).toContain(':root{--bg:#fff;--ink:#1a1a1a;--accent:#1a4d2e}')
      expect(html).not.toContain('color-scheme:light dark')
      expect(html).toContain('@media (prefers-color-scheme: dark){:root{--bg:#fff;--ink:#1a1a1a;--accent:#1a4d2e}}')
      expect(html).not.toContain(`:${String(value)}`)
      expect(html).not.toContain(`:${String(value)};`)
    },
  )

  it('fills missing dark colors from the light palette', async () => {
    const html = await (await verifyPage({ pageTheme: { light: { text: '#123' }, dark: { accent: '#456' } } })).text()
    expect(html).toContain(':root{color-scheme:light dark;--bg:#fff;--ink:#123;--accent:#1a4d2e}')
    expect(html).toContain('@media (prefers-color-scheme: dark){:root{--bg:#fff;--ink:#123;--accent:#456}}')
  })

  it('themes the confirmation form and its password error on retry', async () => {
    const read = vi.spyOn(flow, 'readSignupRequest').mockResolvedValue({ email: 'person@example.com', details: [] })
    try {
      const form = await verifyPage({ pageTheme })
      expect(form.status).toBe(200)
      const html = await form.text()
      expect(html).toContain('Confirm my email')
      expect(html).toContain('--bg:#F0EEDD;--ink:#112233;--accent:#ABC')

      const retry = await verifyPage({ pageTheme }, { password: PW, confirm: 'different password' })
      expect(retry.status).toBe(400)
      const retryHtml = await retry.text()
      expect(retryHtml).toContain('role="alert" class="error"')
      expect(retryHtml).toContain('.error{color:#b00020;font-weight:600}@media (prefers-color-scheme:dark){.error{color:#ff8a80}}')
      expect(retryHtml).toContain('--bg:#F0EEDD;--ink:#112233;--accent:#ABC')
    } finally {
      read.mockRestore()
    }
  })

  it.each([
    ['active', 'You&#39;re in'],
    ['pending', 'Thanks, you&#39;re on the list'],
  ] as const)('themes the %s result page', async (status, title) => {
    const verify = vi.spyOn(flow, 'verifySignup').mockResolvedValue({ status, setCookies: [] })
    try {
      const response = await verifyPage({ pageTheme }, { password: PW, confirm: PW })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('<h1>' + title + '</h1>')
      expect(html).toContain('--bg:#F0EEDD;--ink:#112233;--accent:#ABC')
    } finally {
      verify.mockRestore()
    }
  })

  it('sends a bad dark palette to the light palette whole, and ignores a theme that is not an object', async () => {
    const mixed = await (await verifyPage({ pageTheme: { light: { background: '#def', text: '#123', accent: '#456' }, dark: { background: 'red', text: '#fff' } } })).text()
    expect(mixed).toContain('@media (prefers-color-scheme: dark){:root{--bg:#def;--ink:#123;--accent:#456}}')
    const plain = await (await verifyPage({})).text()
    for (const odd of [true, 1, 'x', ['#fff'], () => 1]) expect(await (await verifyPage({ pageTheme: odd as never })).text()).toBe(plain)
    expect(await (await verifyPage({ pageTheme: { light: { accent: '#456' } } })).text()).not.toContain('color-scheme:light dark')
    for (const dark of [{}, [], { background: 'red' }]) expect(await (await verifyPage({ pageTheme: { dark: dark as never } })).text()).not.toContain('color-scheme:light dark')
  })
})
