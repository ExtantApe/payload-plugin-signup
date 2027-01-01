// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const doc = vi.hoisted(() => ({ id: 'r1' as string | number | undefined, email: 'a@example.test' as string | undefined, status: 'unverified' as string | undefined }))
vi.mock('@payloadcms/ui', () => ({
  useDocumentInfo: () => ({ id: doc.id }),
  useFormFields: (select: (s: [Record<string, { value?: unknown }>, unknown]) => unknown) =>
    select([{ email: { value: doc.email }, status: { value: doc.status } }, undefined]),
}))

import { ResendLinkButton } from '../src/client/ResendLinkButton.js'

const answer = (body: unknown, status = 202) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
const stub = (impl: (url: string, init?: RequestInit) => Promise<Response>) => {
  const fn = vi.fn(impl)
  vi.stubGlobal('fetch', fn)
  return fn
}
const button = () => screen.getByRole('button')
const ok = () => new Response(JSON.stringify({ ok: true, message: 'A new link is on its way.' }), { status: 202 })

beforeEach(() => Object.assign(doc, { id: 'r1', email: 'a@example.test', status: 'unverified' }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ResendLinkButton', () => {
  it('is a real button that names the address, and sends the id once to the resend endpoint', async () => {
    const fetchMock = stub(() => answer({ ok: true, message: 'A new link is on its way.' }))
    render(<ResendLinkButton />)
    expect(button().tagName).toBe('BUTTON')
    expect(button().getAttribute('type')).toBe('button')
    expect(button().textContent).toBe('Resend link')
    expect(button().getAttribute('aria-label')).toBe('Resend link to a@example.test')
    expect(screen.getByText('Sends a new link to a@example.test. The old one stops working.')).toBeTruthy()
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('A new link is on its way.'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/signup/resend')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ id: 'r1' })
    expect(screen.getByRole('alert').textContent).toBe('')
  })

  it('uses aria-disabled (not disabled) while sending, keeps the address in the text and the focus, then frees up', async () => {
    let release: (r: Response) => void = () => {}
    stub(() => new Promise<Response>((r) => (release = r)))
    render(<ResendLinkButton />)
    button().focus()
    fireEvent.click(button())
    await waitFor(() => expect(button().getAttribute('aria-disabled')).toBe('true'))
    expect(button().hasAttribute('disabled')).toBe(false)
    expect(button().hasAttribute('aria-busy')).toBe(false)
    expect(button().textContent).toBe('Sending…')
    expect(button().getAttribute('aria-label')).toBe('Sending… to a@example.test')
    expect(document.activeElement).toBe(button())
    release(ok())
    await waitFor(() => expect(button().getAttribute('aria-disabled')).toBe('false'))
    expect(button().textContent).toBe('Resend link')
    expect(button().getAttribute('aria-label')).toBe('Resend link to a@example.test')
    expect(document.activeElement).toBe(button())
  })

  it('shows the specific reason when the endpoint refuses with a 202 "Not sent"', async () => {
    stub(() => answer({ ok: true, message: 'Not sent: this address is held.' }))
    render(<ResendLinkButton />)
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Not sent: this address is held.'))
    expect(screen.getByRole('status').getAttribute('aria-live')).toBe('polite')
    expect(screen.getByRole('alert').textContent).toBe('')
  })

  it('has the alert region from the start and fills it with the endpoint\'s error on a refusal status', async () => {
    stub(() => answer({ error: { code: 'forbidden', message: 'You can\'t do that.' } }, 403))
    render(<ResendLinkButton />)
    const region = screen.getByRole('alert')
    expect(region.textContent).toBe('')
    fireEvent.click(button())
    await waitFor(() => expect(region.textContent).toContain('You can\'t do that.'))
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('fills the alert when the network fails, and allows another try', async () => {
    const fetchMock = stub(() => Promise.reject(new Error('offline')))
    render(<ResendLinkButton />)
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not reach the server'))
    expect(button().getAttribute('aria-disabled')).toBe('false')
    fireEvent.click(button())
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('sends once when clicked again while sending, even though the button is not disabled', async () => {
    let release: (r: Response) => void = () => {}
    const fetchMock = stub(() => new Promise<Response>((r) => (release = r)))
    render(<ResendLinkButton />)
    fireEvent.click(button())
    fireEvent.click(button())
    fireEvent.click(button())
    release(ok())
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('on its way'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('has a visible focus style and wraps long addresses', () => {
    stub(() => answer({}))
    const { container } = render(<ResendLinkButton />)
    expect(container.querySelector('style')?.textContent).toMatch(/\.signup-resend-button:focus-visible\{outline:3px/)
    expect(container.querySelector('style')?.textContent).toContain('overflow-wrap:anywhere')
    expect(container.querySelector('style')?.textContent).not.toContain('opacity')
  })

  it.each(['pending', 'approved', 'declined'])('shows only a note for a %s request, with no button', (status) => {
    doc.status = status
    stub(() => answer({}))
    render(<ResendLinkButton />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText('Only unconfirmed requests can get a new link.')).toBeTruthy()
  })

  it('renders nothing for a new document or before the status is known', () => {
    stub(() => answer({}))
    doc.id = undefined
    const first = render(<ResendLinkButton />)
    expect(first.container.innerHTML).toBe('')
    first.unmount()
    doc.id = 'r1'
    doc.status = undefined
    expect(render(<ResendLinkButton />).container.innerHTML).toBe('')
  })

  it('still names the button without an address', () => {
    doc.email = undefined
    stub(() => answer({}))
    render(<ResendLinkButton />)
    expect(button().textContent).toBe('Resend link')
  })
})
