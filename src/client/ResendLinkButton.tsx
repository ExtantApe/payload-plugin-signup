'use client'

import { useDocumentInfo, useFormFields } from '@payloadcms/ui'
import React, { useRef, useState } from 'react'

type Props = {
  /** Where the API lives. Default `/api`. */
  apiRoute?: string
  /** The resend endpoint under the API. Default `/signup/resend`. */
  resendPath?: string
}

type Result = { kind: 'ok' | 'refused' | 'error'; text: string }

const css =
  '.signup-resend-button{min-height:24px;min-width:24px;max-width:100%;padding:.5rem .9rem;font:inherit;font-weight:600;border:2px solid currentColor;border-radius:4px;background:transparent;color:inherit;cursor:pointer;overflow-wrap:anywhere;text-align:start}' +
  '.signup-resend-button[aria-disabled="true"]{cursor:progress;border-style:dashed}' +
  '.signup-resend-button:focus-visible{outline:3px solid currentColor;outline-offset:3px}'

/**
 * For staff: sends a new confirmation link for a sign-up request that was never confirmed. It posts to
 * `/api/signup/resend`, and shows the reason the endpoint gives, which only staff ever see. It reads the
 * request's id, address and status from Payload's own document and form state.
 */
export function ResendLinkButton({ apiRoute = '/api', resendPath = '/signup/resend' }: Props) {
  const { id } = useDocumentInfo()
  const email = useFormFields(([fields]) => fields.email?.value)
  const status = useFormFields(([fields]) => fields.status?.value)
  const address = typeof email === 'string' && email ? email : undefined
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const sending = useRef(false)

  // A new sign-up has no id yet, and the status is read once Payload has the form.
  if (id === undefined || id === '' || status === undefined) return null
  if (status !== 'unverified') return <p>Only unconfirmed requests can get a new link.</p>

  const send = async () => {
    // A ref, so quick clicks in the same tick still send once. The button stays focusable while it sends.
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setResult(null)
    try {
      const res = await fetch(`${apiRoute}${resendPath}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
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

  const to = address ? ` to ${address}` : ''
  return (
    <div style={{ margin: '0 0 1rem' }}>
      <style>{css}</style>
      <button type="button" className="signup-resend-button" onClick={send} aria-disabled={busy} aria-label={address ? (busy ? `Sending… to ${address}` : `Resend link to ${address}`) : undefined}>
        {busy ? 'Sending…' : 'Resend link'}
      </button>
      <p style={{ margin: '0.5rem 0 0', overflowWrap: 'anywhere' }}>Sends a new link{to}. The old one stops working.</p>
      <div role="status" aria-live="polite" style={{ marginTop: '0.5rem' }}>
        {result && result.kind !== 'error' ? `${result.kind === 'ok' ? 'Sent: ' : 'Not sent: '}${result.text.replace(/^not sent:\s*/i, '')}` : ''}
      </div>
      <div role="alert" style={{ fontWeight: 600 }}>
        {result?.kind === 'error' ? `Error: ${result.text}` : ''}
      </div>
    </div>
  )
}
