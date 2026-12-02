// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ResendLinkButton } from '../src/client/ResendLinkButton.js'

const answer = (body: unknown, status = 202) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
const stub = (impl: (url: string, init?: RequestInit) => Promise<Response>) => {
  const fn = vi.fn(impl)
  vi.stubGlobal('fetch', fn)
  return fn
}
const button = () => screen.getByRole('button')

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ResendLinkButton', () => {
  it('is a real button that names the address, and sends the id once to the resend endpoint', async () => {
    const fetchMock = stub(() => answer({ ok: true, message: 'A new link is on its way.' }))
    render(<ResendLinkButton id="r1" email="a@example.test" />)
    expect(button().tagName).toBe('BUTTON')
    expect(button().getAttribute('type')).toBe('button')
    expect(button().textContent).toContain('a@example.test')
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('A new link is on its way.'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/signup/resend')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ id: 'r1' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('is disabled and aria-busy while sending, then free again, with focus kept on the button', async () => {
    let release: (r: Response) => void = () => {}
    stub(() => new Promise<Response>((r) => (release = r)))
    render(<ResendLinkButton id="r1" email="a@example.test" />)
    button().focus()
    fireEvent.click(button())
    await waitFor(() => expect(button().hasAttribute('disabled')).toBe(true))
    expect(button().getAttribute('aria-busy')).toBe('true')
    expect(document.activeElement).toBe(button())
    release(new Response(JSON.stringify({ ok: true, message: 'A new link is on its way.' }), { status: 202 }))
    await waitFor(() => expect(button().hasAttribute('disabled')).toBe(false))
    expect(button().getAttribute('aria-busy')).toBe('false')
    expect(document.activeElement).toBe(button())
  })

  it('shows the specific reason when the endpoint refuses with a 202 "Not sent"', async () => {
    stub(() => answer({ ok: true, message: 'Not sent: this address is held.' }))
    render(<ResendLinkButton id={7} email="a@example.test" />)
    fireEvent.click(button())
    const status = await waitFor(() => {
      const el = screen.getByRole('status')
      expect(el.textContent).toBe('Not sent: this address is held.')
      return el
    })
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the endpoint\'s error in an alert on a refusal status', async () => {
    stub(() => answer({ error: { code: 'forbidden', message: 'You can\'t do that.' } }, 403))
    render(<ResendLinkButton id="r1" email="a@example.test" />)
    fireEvent.click(button())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('You can\'t do that.')
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('shows an alert when the network fails, and allows another try', async () => {
    const fetchMock = stub(() => Promise.reject(new Error('offline')))
    render(<ResendLinkButton id="r1" email="a@example.test" />)
    fireEvent.click(button())
    expect((await screen.findByRole('alert')).textContent).toContain('Could not reach the server')
    expect(button().hasAttribute('disabled')).toBe(false)
    fireEvent.click(button())
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('sends once on a double click', async () => {
    let release: (r: Response) => void = () => {}
    const fetchMock = stub(() => new Promise<Response>((r) => (release = r)))
    render(<ResendLinkButton id="r1" email="a@example.test" />)
    fireEvent.click(button())
    fireEvent.click(button())
    fireEvent.click(button())
    release(new Response(JSON.stringify({ ok: true, message: 'A new link is on its way.' }), { status: 202 }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('on its way'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('renders nothing without a request id (a new document)', () => {
    stub(() => answer({}))
    const { container } = render(<ResendLinkButton />)
    expect(container.innerHTML).toBe('')
  })
})
