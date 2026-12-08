import { describe, expect, it } from 'vitest'

import { defaultEmails } from '../src/index.js'
import { plainEmail } from '../src/util.js'

// The default emails link web addresses in their HTML. Only http and https become links. No database.

const BAD = [
  'javascript:x()',
  'JaVaScRiPt:x()',
  ' java\tscript:x()',
  'java\nscript:x()',
  '\u0001javascript:x()',
  'vbscript:x',
  'data:text/html,x',
  '//other.example.com',
  '/\\other.example.com',
  '\\\\other.example.com',
]

const hrefs = (html: string) => (html.match(/<a\b[^>]*\bhref="[^"]*"/gi) ?? []).map((s) => s.replace(/^.*\bhref="/i, '').slice(0, -1))

describe('links in the default emails', () => {
  it('links http and https addresses', () => {
    const { html, text } = plainEmail('Title', ['Open https://example.com/a?b=1 or http://example.com/c'])
    expect(hrefs(html)).toEqual(['https://example.com/a?b=1', 'http://example.com/c'])
    expect(text).toBe('Open https://example.com/a?b=1 or http://example.com/c')
  })

  it('never links any other scheme or a protocol-relative address', () => {
    for (const value of BAD) {
      const { html } = plainEmail('Title', [value, `One ${value} two`])
      expect(hrefs(html), JSON.stringify(value)).toEqual([])
      expect(html).not.toMatch(/<a\b/i)
    }
  })

  it('links only the https part of a value that starts with another scheme', () => {
    const { html } = plainEmail('Title', ['javascript:x()//https://example.com/x'])
    expect(hrefs(html)).toEqual(['https://example.com/x'])
    expect(html).not.toMatch(/href="javascript:/i)
  })

  it('keeps quotes and brackets in a linked address escaped', () => {
    const { html } = plainEmail('Title', ['https://example.com/x"onmouseover="x()\'<b>'])
    expect(html).not.toMatch(/<b>/)
    expect(html).not.toMatch(/"onmouseover=/)
    expect(html).toContain('&quot;onmouseover=&quot;')
    expect(hrefs(html)).toHaveLength(1)
  })

  it('keeps bad values as text in every default email with a link or a note', () => {
    for (const value of BAD) {
      const emails = [
        defaultEmails.verify({ url: value, hours: 24 } as never),
        defaultEmails.approved({ signInURL: value } as never),
        defaultEmails.alreadyHasAccount({ signInURL: value, resetURL: value, account: { status: 'active' } } as never),
        defaultEmails.declined({ note: `Read ${value}` } as never),
        defaultEmails.staffNotice({ about: 'request', reason: 'waiting', url: value } as never),
        defaultEmails.staffNotice({ about: 'signInHelp', url: value } as never),
      ]
      for (const email of emails) expect((email as { html: string }).html, JSON.stringify(value)).not.toMatch(/<a\b/i)
    }
  })
})
