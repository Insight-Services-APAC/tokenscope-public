// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { createEvent } from 'h3'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import clockPin from '../../../server/middleware/clock-pin'

const SAVED = process.env.NUXT_DEPLOY_ENV
afterEach(() => {
  if (SAVED === undefined) delete process.env.NUXT_DEPLOY_ENV
  else process.env.NUXT_DEPLOY_ENV = SAVED
})

function run(url: string) {
  const req = new IncomingMessage(new Socket())
  req.method = 'GET'
  req.url = url
  const res = new ServerResponse(req)
  const event = createEvent(req, res)
  clockPin(event)
  return String(res.getHeader('set-cookie') ?? '')
}

describe('clock pin cookie', () => {
  it('is Secure, HttpOnly and expires, so a pin does not outlive the demo', () => {
    process.env.NUXT_DEPLOY_ENV = 'sandbox'
    const cookie = run('/?clock=2026-08-01T09:00:00Z')
    expect(cookie).toMatch(/ts_clock_pin=/)
    expect(cookie).toMatch(/;\s*Secure/i)
    expect(cookie).toMatch(/;\s*HttpOnly/i)
    expect(cookie).toMatch(/Max-Age=\d+/i)
  })

  it('sets nothing outside a demo-capable environment', () => {
    process.env.NUXT_DEPLOY_ENV = 'production'
    expect(run('/?clock=2026-08-01T09:00:00Z')).toBe('')
  })
})
