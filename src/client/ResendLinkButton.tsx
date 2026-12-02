'use client'

import React, { useEffect, useRef, useState } from 'react'

type Props = {
  /** The request's id. Payload gives it on the edit page; without it, the id is read from the page address. */
  id?: number | string
  /** The request's address, for the label. Without it the button asks for it once. */
  email?: string
  /** What Payload knows about the document, when it passes it. */
  data?: { id?: number | string; email?: string }
  /** Where the API lives. Default `/api`. */
  apiRoute?: string
  /** Where the sign-up endpoints live under the API. Default `/signup/resend`. */
  resendPath?: string
}

type Result = { kind: 'ok' | 'refused' | 'error'; text: string }

const box: React.CSSProperties = { margin: '0 0 1rem' }
const buttonStyle = (busy: boolean): React.CSSProperties => ({
  minHeight: 24,
  minWidth: 24,
  padding: '0.5rem 0.9rem',
  font: 'inherit',
  fontWeight: 600,
  border: '2px solid currentColor',
  borderRadius: 4,
  background: 'transparent',
  color: 'inherit',
  cursor: busy ? 'progress' : 'pointer',
  opacity: busy ? 0.7 : 1,
})

/** The request's id from an admin edit address (`/admin/collections/<slug>/<id>`), or null on any other page. */
const idFromPage = (): { slug: string; id: string } | null => {
  const parts = window.location.pathname.split('/').filter(Boolean)
  const at = parts.lastIndexOf('collections')
  const slug = parts[at + 1]
  const id = parts[at + 2]
  return at >= 0 && slug && id && id !== 'create' ? { slug, id: decodeURIComponent(id) } : null
}

/**
 * For staff: sends a new confirmation link for a sign-up request that was never confirmed. It posts to
 * `/api/signup/resend`, and shows the reason the endpoint gives, which only staff ever see.
 */
export function ResendLinkButton({ id, email, data, apiRoute = '/api', resendPath = '/signup/resend' }: Props) {
  const page = useRef<{ slug: string; id: string } | null | undefined>(undefined)
  if (page.current === undefined && typeof window !== 'undefined') page.current = id ?? data?.id ? null : idFromPage()
  const requestID = id ?? data?.id ?? page.current?.id
  const [address, setAddress] = useState<string | undefined>(email ?? data?.email)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const sending = useRef(false)

  // Without the address from Payload, read it once from the request itself, so the label can name it.
  useEffect(() => {
    if (address || !page.current) return
    let live = true
    fetch(`${apiRoute}/${page.current.slug}/${encodeURIComponent(page.current.id)}?depth=0`, { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((doc: { email?: string } | null) => live && doc?.email && setAddress(doc.email))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [address, apiRoute])

  // A new sign-up has no id yet, so there is nothing to resend.
  if (requestID === undefined || requestID === '') return null

  const send = async () => {
    // A ref, so two quick clicks in the same tick still send once.
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`${apiRoute}${resendPath}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: requestID }),
      })
      const body = (await res.json().catch(() => null)) as { message?: string; error?: { message?: string } } | null
      if (res.ok) {
        const text = body?.message ?? 'Sent.'
        // The endpoint answers 202 for a refusal too ("Not sent: ..."), so the words decide the label.
        setResult({ kind: /^not sent/i.test(text) ? 'refused' : 'ok', text })
      } else setResult({ kind: 'error', text: body?.error?.message ?? body?.message ?? `The request failed (${res.status}).` })
    } catch {
      setResult({ kind: 'error', text: 'Could not reach the server. Check your connection and try again.' })
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return (
    <div style={box}>
      <button type="button" onClick={send} disabled={busy} aria-busy={busy} style={buttonStyle(busy)}>
        {busy ? 'Sending…' : address ? `Resend the confirmation link to ${address}` : 'Resend the confirmation link'}
      </button>
      <div role="status" aria-live="polite" style={{ marginTop: '0.5rem' }}>
        {result && result.kind !== 'error' ? `${result.kind === 'ok' ? 'Sent: ' : 'Not sent: '}${result.text.replace(/^not sent:\s*/i, '')}` : ''}
      </div>
      {result?.kind === 'error' ? (
        <p role="alert" style={{ margin: '0.5rem 0 0', fontWeight: 600 }}>
          Error: {result.text}
        </p>
      ) : null}
    </div>
  )
}
