// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import { AnthropicEnterpriseClient } from '../../../server/anthropic/enterprise-client'

const KEY = 'sk-ant-analytics-secretbodyvalue'
const OPTS = { startingAt: '2026-01-01', endingAt: '2026-01-02' } as never

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('AnthropicEnterpriseClient transport', () => {
  it('refuses an http endpoint with a key in a production deployment, naming the host only', async () => {
    vi.stubEnv('NUXT_DEPLOY_ENV', 'production')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const client = new AnthropicEnterpriseClient('http://api.example.com', KEY)
    const err = await client.getUserUsageReport(OPTS).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('api.example.com')
    expect(err.message).not.toContain(KEY)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends redirect manual and treats a redirect as an error naming the host', async () => {
    vi.stubEnv('NUXT_DEPLOY_ENV', 'production')
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.net/' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const client = new AnthropicEnterpriseClient('https://api.example.com', KEY)
    const err = await client.getUserUsageReport(OPTS).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('api.example.com')
    expect(err.message).not.toContain(KEY)
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.redirect).toBe('manual')
  })
})
