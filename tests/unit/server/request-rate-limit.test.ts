// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { H3Event } from 'h3'
import {
  createRateLimiter,
  enforceRequestRateLimit,
  readRateLimitConfig,
  type RateLimitConfig,
} from '../../../server/utils/request-rate-limit'
import { isRateLimitExempt } from '../../../server/middleware/rate-limit'
const runtime = vi.hoisted(() => ({ cookieName: undefined as string | undefined }))
vi.mock('nitropack/runtime', () => ({
  useRuntimeConfig: () => ({ oidc: { session: runtime.cookieName ? { cookieName: runtime.cookieName } : {} } }),
}))

const CONFIG: RateLimitConfig = { windowMs: 300_000, anonymous: 3, signedIn: 3, signedInPerAddress: 10 }

function ev(opts: { peer?: string; cookie?: string; authorization?: string; xff?: string }): H3Event {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.authorization) headers.authorization = opts.authorization
  if (opts.xff) headers['x-forwarded-for'] = opts.xff
  const res = { headers: {} as Record<string, unknown>, setHeader(n: string, v: unknown) { this.headers[n.toLowerCase()] = v } }
  return { path: '/api/v1/me', node: { req: { headers, socket: { remoteAddress: opts.peer ?? '203.0.113.1' } }, res }, context: {} } as unknown as H3Event
}

function status(e: H3Event, store: ReturnType<typeof createRateLimiter>, now = 1_000): number {
  try {
    enforceRequestRateLimit(e, CONFIG, now, store)
    return 200
  } catch (err) {
    return (err as { statusCode: number }).statusCode
  }
}

afterEach(() => {
  runtime.cookieName = undefined
  delete process.env.NUXT_OIDC_AUTH_DEV_MODE
})

describe('anonymous requests: per address', () => {
  it('refuses the request after the limit, and another address is unaffected', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) expect(status(ev({}), store)).toBe(200)
    expect(status(ev({}), store)).toBe(429)
    expect(status(ev({ peer: '203.0.113.2' }), store)).toBe(200)
  })

  it('rotating X-Forwarded-For does not buy a new bucket', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) expect(status(ev({ xff: `198.18.0.${i}, 203.0.113.1` }), store)).toBe(200)
    expect(status(ev({ xff: '198.18.9.9, 203.0.113.1' }), store)).toBe(429)
  })

  it('the window resets, and Retry-After is set on a refusal', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) status(ev({}), store)
    const refused = ev({})
    expect(status(refused, store, 1_000)).toBe(429)
    expect((refused.node.res as unknown as { headers: Record<string, unknown> }).headers['retry-after']).toBe(300)
    expect(status(ev({}), store, 1_000 + 300_001)).toBe(200)
  })
})

describe('signed-in requests: per session', () => {
  it('two sessions behind one address each get their own limit', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) expect(status(ev({ cookie: 'nuxt-oidc-auth=sealed-a' }), store)).toBe(200)
    expect(status(ev({ cookie: 'nuxt-oidc-auth=sealed-a' }), store)).toBe(429)
    expect(status(ev({ cookie: 'nuxt-oidc-auth=sealed-b' }), store)).toBe(200)
  })

  it('a bearer credential is keyed on the credential, not the address', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) expect(status(ev({ authorization: 'Bearer one' }), store)).toBe(200)
    expect(status(ev({ authorization: 'Bearer one' }), store)).toBe(429)
    expect(status(ev({ authorization: 'Bearer two' }), store)).toBe(200)
  })

  it('forged, rotating session cookies still hit the per-address ceiling', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 10; i++) expect(status(ev({ cookie: `nuxt-oidc-auth=forged-${i}` }), store)).toBe(200)
    expect(status(ev({ cookie: 'nuxt-oidc-auth=forged-new' }), store)).toBe(429)
  })

  it('the login-transaction cookies alone are not a sign-in', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) expect(status(ev({ cookie: '__Host-oidc=tx-1; oidc=tx-2' }), store)).toBe(200)
    expect(status(ev({ cookie: '__Host-oidc=tx-3' }), store)).toBe(429)
  })

  it('a configured session cookie name is the one that counts', () => {
    runtime.cookieName = 'ts-session'
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) expect(status(ev({ cookie: 'ts-session=a' }), store)).toBe(200)
    expect(status(ev({ cookie: 'ts-session=a' }), store)).toBe(429)
    expect(status(ev({ cookie: 'ts-session=b' }), store)).toBe(200)
    expect(status(ev({ cookie: 'nuxt-oidc-auth=c' }), store)).toBe(200)
  })

  it('a signed-in request does not spend the anonymous bucket', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 3; i++) status(ev({}), store)
    expect(status(ev({ cookie: 'nuxt-oidc-auth=sealed-a' }), store)).toBe(200)
  })
})

describe('limiter bounds', () => {
  it('rotating invented cookies past capacity cannot evict a live address bucket', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 10; i++) status(ev({ cookie: `nuxt-oidc-auth=seed-${i}` }), store)
    expect(status(ev({ cookie: 'nuxt-oidc-auth=seed-x' }), store)).toBe(429)
    for (let i = 0; i < 50_500; i++) store.take(`s:churn-${i}`, 3, 300_000, 1_000)
    expect(status(ev({ cookie: 'nuxt-oidc-auth=fresh-1' }), store)).toBe(429)
  })

  it('a request refused at the address ceiling does not touch its credential bucket', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 10; i++) status(ev({ cookie: `nuxt-oidc-auth=seed-${i}` }), store)
    const before = store.size()
    for (let i = 0; i < 20; i++) expect(status(ev({ cookie: `nuxt-oidc-auth=invented-${i}` }), store)).toBe(429)
    expect(store.size()).toBe(before)
  })

  it('never tracks more keys than the cap allows to grow without bound, and sweeps expired ones', () => {
    const store = createRateLimiter()
    for (let i = 0; i < 100; i++) store.take(`k${i}`, 5, 1000, 0)
    expect(store.size()).toBe(100)
    for (let i = 0; i < 20; i++) store.take(`n${i}`, 5, 1000, 5000)
    expect(store.size()).toBeLessThan(100)
  })
})

describe('readRateLimitConfig', () => {
  it('defaults to 150 per 300 seconds for anonymous traffic and 1200 for one sign-in', () => {
    expect(readRateLimitConfig({})).toEqual({ windowMs: 300_000, anonymous: 150, signedIn: 1200, signedInPerAddress: 3000 })
  })
  it('the signed-in default covers 40 page views of about 20 counted requests each, and stays under the per-address ceiling', () => {
    const { signedIn, signedInPerAddress } = readRateLimitConfig({})
    expect(signedIn).toBeGreaterThanOrEqual(40 * 20)
    expect(signedIn).toBeLessThan(signedInPerAddress)
  })
  it('reads the installer settings and ignores junk', () => {
    expect(
      readRateLimitConfig({ RATE_LIMIT_WINDOW_SECONDS: '60', RATE_LIMIT_ANONYMOUS: '20', RATE_LIMIT_SIGNED_IN: 'abc', RATE_LIMIT_SIGNED_IN_PER_ADDRESS: '-1' }),
    ).toEqual({ windowMs: 60_000, anonymous: 20, signedIn: 1200, signedInPerAddress: 3000 })
  })
  it('dev mode keeps the high bounded profile', () => {
    expect(readRateLimitConfig({ NUXT_OIDC_AUTH_DEV_MODE: 'true' }).anonymous).toBe(5000)
  })
})

describe('exempt paths', () => {
  it('exempts the health probe (with query) and hashed assets only', () => {
    expect(isRateLimitExempt('/api/health')).toBe(true)
    expect(isRateLimitExempt('/api/health?probe=live')).toBe(true)
    expect(isRateLimitExempt('/_nuxt/entry.abc.js')).toBe(true)
    expect(isRateLimitExempt('/api/health/extra')).toBe(false)
    expect(isRateLimitExempt('/api/v1/oauth/register')).toBe(false)
  })
})

describe('paths that take no credential', () => {
  const at = (path: string, opts: Parameters<typeof ev>[0]) => Object.assign(ev(opts), { path })

  it.each(['/api/v1/oauth/register', '/api/v1/oauth/token?x=1', '/api/v1/plugin/marketplace.json', '/.well-known/oauth-authorization-server'])(
    '%s charges the anonymous bucket whatever header or cookie is made up',
    (path) => {
      const store = createRateLimiter()
      for (let i = 0; i < 3; i++) expect(status(at(path, { authorization: `Bearer junk-${i}` }), store)).toBe(200)
      expect(status(at(path, { authorization: 'Bearer junk-9' }), store)).toBe(429)
      expect(status(at(path, { cookie: 'nuxt-oidc-auth=junk' }), store)).toBe(429)
    },
  )

  it('a page a middleware marks as taking none does the same', () => {
    const store = createRateLimiter()
    const marked = (i: number) => Object.assign(ev({ authorization: `Bearer junk-${i}` }), { context: { takesNoCredential: true } })
    for (let i = 0; i < 3; i++) expect(status(marked(i), store)).toBe(200)
    expect(status(marked(9), store)).toBe(429)
  })

  it('every other path still gives a credential the signed-in budget, /api/v1/meta included', () => {
    const store = createRateLimiter()
    for (const path of ['/api/v1/meta/build', '/api/v1/me/home', '/api/v1/oauth/authorize', '/api/v1/oauth/tokens']) {
      for (let i = 0; i < 2; i++) expect(status(at(path, { cookie: `nuxt-oidc-auth=${path}` }), store), path).toBe(200)
    }
    for (let i = 0; i < 3; i++) expect(status(ev({}), store)).toBe(200)
  })
})

describe('IPv6 is counted by its first 64 bits', () => {
  it('addresses in one /64 share a bucket, and the next /64 has its own', () => {
    const store = createRateLimiter()
    for (let i = 1; i <= 3; i++) expect(status(ev({ peer: `2001:db8:1:2::${i}` }), store)).toBe(200)
    expect(status(ev({ peer: '2001:0DB8:0001:0002:ffff:ffff:ffff:ffff' }), store)).toBe(429)
    expect(status(ev({ peer: '2001:db8:1:3::1' }), store)).toBe(200)
  })
})
