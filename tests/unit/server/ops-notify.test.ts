// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { buildNtfyPayload } from '../../../shared/ops-alert/conditions'
import { ntfyPriority, ntfyTitle, sendOpsNotification } from '../../../server/observability/ops-notify'

const TS = new Date('2026-07-01T10:00:00Z')
const URL_OK = 'https://ntfy.sh/x0000000000000000000000000000000000000000000000000000000000000000'

function capture(status: number) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response(null, { status })
  }) as typeof fetch
  return { calls, fetchFn }
}

const critical = buildNtfyPayload({ severity: 'critical', condition: 'telemetry-read', env: 'dev', ts: TS })
const warning = buildNtfyPayload({ severity: 'warning', condition: 'inbox-aging', env: 'dev', ts: TS, count: 7 })

describe('sendOpsNotification', () => {
  it('never follows a redirect: it asks fetch not to, and a 3xx answer is a failed delivery', async () => {
    const { calls, fetchFn } = capture(308)
    const res = await sendOpsNotification(critical, 'alert', { url: URL_OK, fetchFn })
    expect(calls[0]!.init.redirect).toBe('manual')
    expect(res).toMatchObject({ delivered: false, status: 308 })
  })

  it('empty URL = disabled (the sandbox/local default) — nothing is sent', async () => {
    const { calls, fetchFn } = capture(200)
    const res = await sendOpsNotification(critical, 'alert', { url: '', fetchFn })
    expect(res).toEqual({ delivered: false, status: null, disabled: true })
    expect(calls.length).toBe(0)
  })

  it('critical → Priority urgent; Title names env + severity + condition', async () => {
    const { calls, fetchFn } = capture(200)
    const res = await sendOpsNotification(critical, 'alert', { url: URL_OK, fetchFn })
    expect(res.delivered).toBe(true)
    expect(res.status).toBe(200)
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers.Priority).toBe('urgent')
    expect(headers.Title).toBe('TokenScope DEV critical: telemetry-read')
  })

  it('warning → default priority; body carries only allowlisted fields', async () => {
    const { calls, fetchFn } = capture(200)
    await sendOpsNotification(warning, 'alert', { url: URL_OK, fetchFn })
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers.Priority).toBe('default')
    const body = String(calls[0]!.init.body)
    expect(body).toContain('condition: inbox-aging')
    expect(body).toContain('count: 7')
    for (const line of body.split('\n')) {
      expect(line).toMatch(/^(condition|severity|env|ts|count): /)
    }
  })

  it('recovered → Title says recovered, priority default even off a critical', async () => {
    expect(ntfyTitle(critical, 'recovered')).toBe('TokenScope DEV recovered: telemetry-read')
    expect(ntfyPriority(critical, 'recovered')).toBe('default')
  })

  it('a non-2xx is NOT delivered (ar-M16: the state machine retries next run)', async () => {
    const { fetchFn } = capture(503)
    const res = await sendOpsNotification(critical, 'alert', { url: URL_OK, fetchFn })
    expect(res).toEqual({ delivered: false, status: 503, disabled: false })
  })

  it('a thrown fetch resolves undelivered with a null status — never throws', async () => {
    const fetchFn = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const res = await sendOpsNotification(critical, 'alert', { url: URL_OK, fetchFn })
    expect(res).toEqual({ delivered: false, status: null, disabled: false })
  })
})

describe('sendOpsNotification — https only', () => {
  const HTTP_URL = 'http://ntfy.example.com/topicsecret'

  it('refuses http in a production deployment and sends nothing', async () => {
    const prev = process.env.NUXT_DEPLOY_ENV
    process.env.NUXT_DEPLOY_ENV = 'production'
    try {
      const { calls, fetchFn } = capture(200)
      const res = await sendOpsNotification(critical, 'alert', { url: HTTP_URL, fetchFn })
      expect(res).toEqual({ delivered: false, status: null, disabled: false })
      expect(calls.length).toBe(0)
    } finally {
      if (prev === undefined) delete process.env.NUXT_DEPLOY_ENV
      else process.env.NUXT_DEPLOY_ENV = prev
    }
  })

  it('allows http in a sandbox deployment', async () => {
    const prev = process.env.NUXT_DEPLOY_ENV
    process.env.NUXT_DEPLOY_ENV = 'sandbox'
    try {
      const { calls, fetchFn } = capture(200)
      const res = await sendOpsNotification(critical, 'alert', { url: HTTP_URL, fetchFn })
      expect(res.delivered).toBe(true)
      expect(calls.length).toBe(1)
    } finally {
      if (prev === undefined) delete process.env.NUXT_DEPLOY_ENV
      else process.env.NUXT_DEPLOY_ENV = prev
    }
  })
})
