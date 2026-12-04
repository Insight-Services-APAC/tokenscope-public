// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import { AnthropicAnalyticsClient } from '../../../server/anthropic/client'

const KEY = 'sk-ant-admin01-secretbodyvalue'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('AnthropicAnalyticsClient transport', () => {
  it('refuses an http endpoint with a key in a production deployment, naming the host only', async () => {
    vi.stubEnv('NUXT_DEPLOY_ENV', 'production')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const client = new AnthropicAnalyticsClient('http://api.example.com', KEY)
    const err = await client.getCostReport({ startingAt: '2026-01-01', endingAt: '2026-01-02' }).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('api.example.com')
    expect(err.message).not.toContain(KEY)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('allows an http endpoint in a sandbox deployment', async () => {
    vi.stubEnv('NUXT_DEPLOY_ENV', 'sandbox')
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const client = new AnthropicAnalyticsClient('http://localhost:9999', KEY)
    const res = await client.getCostReport({ startingAt: '2026-01-01', endingAt: '2026-01-02' })
    expect(res.data).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('sends redirect manual and treats a redirect as an error naming the host, not the key', async () => {
    vi.stubEnv('NUXT_DEPLOY_ENV', 'production')
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const client = new AnthropicAnalyticsClient('https://api.example.com', KEY)
    const err = await client.getClaudeCodeUsage({ startingAt: '2026-01-01' }).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('api.example.com')
    expect(err.message).not.toContain(KEY)
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.redirect).toBe('manual')
  })
})
