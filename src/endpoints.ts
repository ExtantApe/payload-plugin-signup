import type { Endpoint, PayloadRequest } from 'payload'

import { isManager } from './access.js'
import { currentMode, readSignupRequest, type RequestDetail, resendSignup, submitSignup, verifySignup } from './flow.js'
import { droppedHelpCount, requestSignInHelp } from './signInHelp.js'
import type { ResolvedSignup, SignupPluginOptions } from './types.js'
import { safeError, SignupError } from './util.js'

/** A JSON answer. `setCookies` are the cookies the site's checks asked for, set on this response. */
const json = (body: unknown, status = 200, setCookies: string[] = []) => {
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  for (const cookie of setCookies) headers.append('Set-Cookie', cookie)
  return Response.json(body, { status, headers })
}
const failure = (error: unknown, req: PayloadRequest) => {
  if (error instanceof SignupError) return json({ error: { code: error.code, message: error.message } }, error.status, error.setCookies)
  req.payload.logger.error({ err: safeError(error), msg: 'signup: request failed' })
  return json({ error: { code: 'error', message: 'Something went wrong. Please try again later.' } }, 500)
}
const body = async (req: PayloadRequest): Promise<Record<string, unknown>> => {
  try {
    const type = req.headers.get('content-type') ?? ''
    if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) return Object.fromEntries((await req.formData!()).entries())
    return ((await req.json?.()) ?? {}) as Record<string, unknown>
  } catch {
    return {}
  }
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const hexColor = (value: unknown) => (typeof value === 'string' && /^#[0-9a-f]{3}$|^#[0-9a-f]{6}$/i.test(value) ? value : undefined)
type PagePalette = { background: string; text: string; accent: string }
// One palette. Any invalid value sends the whole palette to its fallback, so a bad value can't pair a host color with a default.
const pagePalette = (colors: unknown, fallback: PagePalette): PagePalette => {
  const o = colors && typeof colors === 'object' ? (colors as Record<string, unknown>) : {}
  const given = [o.background, o.text, o.accent]
  if (given.some((v) => v !== undefined && hexColor(v) === undefined)) return fallback
  return { background: hexColor(given[0]) ?? fallback.background, text: hexColor(given[1]) ?? fallback.text, accent: hexColor(given[2]) ?? fallback.accent }
}

const pageStyles = (given: SignupPluginOptions['pageTheme']) => {
  const theme = given && typeof given === 'object' && !Array.isArray(given) ? given : undefined
  const light = pagePalette(theme?.light, { background: '#fff', text: '#1a1a1a', accent: '#1a4d2e' })
  const dark = pagePalette(theme?.dark, light)
  const { background, text, accent } = light
  // Only ask for dark browser controls when the dark palette really differs from the light one.
  const scheme = JSON.stringify(dark) !== JSON.stringify(light) ? 'color-scheme:light dark;' : ''

  return (
    (theme ? `:root{${scheme}--bg:${background};--ink:${text};--accent:${accent}}` : '') +
    `body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:${theme ? 'var(--ink)' : text};background:${theme ? 'var(--bg)' : background}}` +
    'button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:0;' +
    (theme ? 'background:var(--accent);border-color:var(--accent);color:var(--bg);' : `background:${accent};color:${background};`) +
    'cursor:pointer}' +
    `button:focus-visible,input:focus-visible{outline:3px solid ${theme ? 'var(--ink)' : '#f2a900'};outline-offset:2px}` +
    'dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}dt{font-weight:600}dd{margin:0}input{font:inherit;padding:.5rem;width:100%;max-width:20rem;box-sizing:border-box}.error{color:#b00020;font-weight:600}@media (prefers-color-scheme:dark){.error{color:#ff8a80}}' +
    (theme
      ? `@media (prefers-color-scheme: dark){:root{--bg:${dark.background};--ink:${dark.text};--accent:${dark.accent}}}`
      : '@media (prefers-color-scheme:dark){body{background:#121212;color:#eee}}')
  )
}

/** A bare page for sites without their own: readable, keyboard-friendly, no scripts. */
const makePage = (theme: SignupPluginOptions['pageTheme']) => {
  const styles = pageStyles(theme)
  return (title: string, inner: string, status = 200, setCookies: string[] = []) =>
    withSetCookies(new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)}</title>` +
        `<style>${styles}</style>` +
        `</head><body><main><h1>${escape(title)}</h1>${inner}</main></body></html>`,
      { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } },
    ), setCookies)
}
/** Set the cookies the site's checks asked for on this response. */
function withSetCookies(res: Response, setCookies: string[] = []) {
  for (const cookie of setCookies) res.headers.append('Set-Cookie', cookie)
  return res
}

/** What they asked for, so they can see it's their request before confirming. */
const summary = (shown: { email: string; details: RequestDetail[] } | null) =>
  shown
    ? `<p>You asked for an account as <strong>${escape(shown.email)}</strong>.</p>` +
      (shown.details.length ? `<dl>${shown.details.map((d) => `<dt>${escape(d.label)}</dt><dd>${escape(d.value)}</dd>`).join('')}</dl>` : '')
    : ''

/** Choose a password, twice, then confirm. Labels and autocomplete hints for password managers and screen readers. */
const confirmForm = (req: PayloadRequest, token: string, shown: { email: string; details: RequestDetail[] } | null = null) => {
  const min = (req.payload.config.custom?.signup as { minPasswordLength?: number } | undefined)?.minPasswordLength ?? 10
  return (
    summary(shown) +
    `<p>Choose the password for your account, then press the button to confirm this is your email address.</p>` +
    `<form method="post" action="${escape(req.payload.config.routes.api)}/signup/verify">` +
    `<input type="hidden" name="token" value="${escape(token)}">` +
    `<p><label for="password">Password (at least ${min} characters)</label><br><input id="password" name="password" type="password" autocomplete="new-password" minlength="${min}" maxlength="256" required></p>` +
    `<p><label for="confirm">The same password again</label><br><input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="${min}" maxlength="256" required></p>` +
    `<button type="submit">Confirm my email</button></form>` +
    `<p>If you didn't ask for an account, close this page. Nothing happens unless you press the button.</p>`
  )
}

const buildSignupEndpoints = (page: ReturnType<typeof makePage>): Endpoint[] => [
  {
    // What the form should show: open to requests or not, and the message when it isn't.
    path: '/signup/mode',
    method: 'get',
    handler: async (req) => {
      const { mode, message } = await currentMode(req.payload)
      return json({ mode, accepting: mode === 'open' || mode === 'approval', message })
    },
  },
  {
    path: '/signup/request',
    method: 'post',
    handler: async (req) => {
      try {
        const b = await body(req)
        const { setCookies, ...out } = await submitSignup(req.payload, { email: b.email, details: b.details, answers: b.answers, humanToken: typeof b.humanToken === 'string' ? b.humanToken : undefined }, req)
        return json(out, 202, setCookies)
      } catch (error) {
        return failure(error, req)
      }
    },
  },
  {
    // The link in the email. Opening it never verifies by itself (mail scanners open links): the person chooses
    // their password here and presses the button, so the account is made by whoever owns the inbox.
    path: '/signup/verify',
    method: 'get',
    handler: async (req) => {
      const token = new URL(req.url ?? 'http://x').searchParams.get('token') ?? ''
      // Show the request so they know what they're confirming. Reading changes nothing, so a mail scanner opening
      // the link is harmless. A dead link says so now, rather than after they've typed a password twice.
      try {
        return page('Confirm your email', confirmForm(req, token, await readSignupRequest(req.payload, { token }, req)))
      } catch (error) {
        if (error instanceof SignupError && error.code === 'badLink') return page('That didn\'t work', `<p>${escape(error.message)}</p>`, 400)
        if (!(error instanceof SignupError)) req.payload.logger.error({ err: safeError(error), msg: 'signup: request not readable for the confirm page' })
        // Too many tries or a lookup that broke: the form still works, without the summary.
        return page('Confirm your email', confirmForm(req, token))
      }
    },
  },
  {
    // The same details as the confirm page, as JSON, for a site's own page. Reads only: the link still works.
    path: '/signup/details',
    method: 'get',
    handler: async (req) => {
      try {
        const token = new URL(req.url ?? 'http://x').searchParams.get('token') ?? ''
        return json(await readSignupRequest(req.payload, { token }, req))
      } catch (error) {
        return failure(error, req)
      }
    },
  },
  {
    path: '/signup/verify',
    method: 'post',
    handler: async (req) => {
      const b = await body(req)
      const html = !(req.headers.get('content-type') ?? '').includes('json')
      try {
        // The page asks twice; the JSON API leaves that to the site's own form.
        if (html && b.password !== b.confirm) throw new SignupError('passwordMismatch', 'The two passwords don\'t match. Please type the same password twice.')
        const { setCookies, ...out } = await verifySignup(req.payload, { token: b.token, password: b.password }, req)
        if (!html) return json(out, 200, setCookies)
        // The site's own page to land on: a same-site path that `afterConfirm` gave and the flow checked.
        if (out.next)
          return withSetCookies(new Response(null, { status: 303, headers: { Location: out.next, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } }), setCookies)
        return out.status === 'active'
          ? page('You\'re in', '<p>Your email is confirmed and your account is ready. We\'ve sent you an email with the sign-in link.</p>', 200, setCookies)
          : page('Thanks, you\'re on the list', '<p>Your email is confirmed. A person will look at your request, and we\'ll email you when it\'s decided.</p>', 200, setCookies)
      } catch (error) {
        if (!html) return failure(error, req)
        const message = error instanceof SignupError ? error.message : 'Something went wrong. Please try again later.'
        // A password problem keeps the form, so they can try again with the same link.
        if (error instanceof SignupError && (error.code === 'password' || error.code === 'passwordMismatch')) {
          // A short password came back from verifySignup, which already counted this try. A mismatch never reached
          // it, so that read counts, and the page can't be used to read past the limit.
          const shown = await readSignupRequest(req.payload, { token: b.token }, req, { countAttempt: error.code === 'passwordMismatch' }).catch((e) => {
            if (!(e instanceof SignupError)) req.payload.logger.error({ err: safeError(e), msg: 'signup: request not readable for the confirm page' })
            return null
          })
          return page('Confirm your email', `<p role="alert" class="error">${escape(message)}</p>${confirmForm(req, String(b.token ?? ''), shown)}`, 400)
        }
        return page('That didn\'t work', `<p>${escape(message)}</p>`, error instanceof SignupError ? error.status : 500, error instanceof SignupError ? error.setCookies : [])
      }
    },
  },
  {
    // For managers only: a new link for a request that hasn't been confirmed. The answer says what happened, so no visitor gets it.
    path: '/signup/resend',
    method: 'post',
    handler: async (req) => {
      try {
        // JSON only: a form post from another site can't send this without a preflight the browser refuses.
        if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) throw new SignupError('unsupported', 'Send this as JSON.', 415)
        const o = req.payload.config.custom?.signup as ResolvedSignup
        if (!(await isManager(o, { req }))) throw new SignupError('forbidden', 'You can\'t do that.', 403)
        const id = (await body(req)).id
        if ((typeof id !== 'string' && typeof id !== 'number') || id === '') throw new SignupError('notFound', 'That request wasn\'t found.', 404)
        // Read as this manager, so a tenant plugin's access applies: what they can't read answers like what doesn't exist.
        const seen = await req.payload.findByID({ collection: o.requests as never, id, depth: 0, overrideAccess: false, user: req.user, disableErrors: true, req }).catch(() => null)
        if (!seen) throw new SignupError('notFound', 'That request wasn\'t found.', 404)
        return json(await resendSignup(req.payload, id, req), 202)
      } catch (error) {
        return failure(error, req)
      }
    },
  },
]

export const signupEndpoints = buildSignupEndpoints(makePage(undefined))
export const makeSignupEndpoints = (theme: SignupPluginOptions['pageTheme']): Endpoint[] =>
  theme ? buildSignupEndpoints(makePage(theme)) : signupEndpoints

/** Added only with `signInHelp`. The answer is the same whether or not the request was stored. */
export const signInHelpEndpoints: Endpoint[] = [
  {
    path: '/signup/sign-in-help',
    method: 'post',
    handler: async (req) => {
      try {
        const b = await body(req)
        return json(await requestSignInHelp(req.payload, { email: b.email, message: b.message }, req), 202)
      } catch (error) {
        return failure(error, req)
      }
    },
  },
  {
    // For managers only: how many help requests were dropped in the last `hours` (1 to 168, default 24). A count and
    // nothing else. With `scopeField`, only a manager who sees every site (`signInHelp.sites` answers 'all') gets it.
    path: '/signup/sign-in-help/dropped',
    method: 'get',
    handler: async (req) => {
      try {
        const o = req.payload.config.custom?.signup as ResolvedSignup
        if (!(await isManager(o, { req }))) throw new SignupError('forbidden', 'You can\'t do that.', 403)
        if (o.scopeField) {
          let sites: unknown
          try {
            sites = await o.signInHelp?.sites?.({ req })
          } catch {
            sites = null
          }
          if (sites !== 'all') throw new SignupError('forbidden', 'You can\'t do that.', 403)
        }
        const asked = new URL(req.url ?? 'http://x').searchParams.get('hours')
        const hours = asked === null ? 24 : Number(asked)
        if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new SignupError('hours', 'Ask for a whole number of hours from 1 to 168.', 400)
        const dropped = await droppedHelpCount(req.payload, Date.now() - hours * 3_600_000)
        if (dropped === null) throw new SignupError('unavailable', 'The count can\'t be read just now.', 503)
        return json({ dropped, hours })
      } catch (error) {
        return failure(error, req)
      }
    },
  },
]
