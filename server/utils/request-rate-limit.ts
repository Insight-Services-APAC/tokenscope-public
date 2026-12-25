import { createHash } from 'node:crypto'
import { createError, getCookie, getHeader, setHeader, type H3Event } from 'h3'
import { useRuntimeConfig } from 'nitropack/runtime'
import { clientAddress, rateLimitAddress } from './client-address'

export interface RateLimitConfig {
  windowMs: number
  anonymous: number
  signedIn: number
  signedInPerAddress: number
}

const MAX_TRACKED_KEYS = 50_000
const SWEEP_BATCH = 8
const DEFAULT_SESSION_COOKIE = 'nuxt-oidc-auth'

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export function readRateLimitConfig(env: NodeJS.ProcessEnv = process.env): RateLimitConfig {
  if (env.NUXT_OIDC_AUTH_DEV_MODE === 'true') {
    return { windowMs: 1000, anonymous: 5000, signedIn: 5000, signedInPerAddress: 5000 }
  }
  return {
    windowMs: positiveInt(env.RATE_LIMIT_WINDOW_SECONDS, 300) * 1000,
    anonymous: positiveInt(env.RATE_LIMIT_ANONYMOUS, 150),
    // why(security): one page view makes about 20 counted requests (its HTML, server-side reads, browser reads), so 1200 lets a person browse 60 pages in the window while a script running flat out still stops within seconds.
    signedIn: positiveInt(env.RATE_LIMIT_SIGNED_IN, 1200),
    signedInPerAddress: positiveInt(env.RATE_LIMIT_SIGNED_IN_PER_ADDRESS, 3000),
  }
}

export interface RateLimiter {
  take(key: string, limit: number, windowMs: number, now: number): number
  size(): number
}

type Bucket = { count: number; resetAt: number }

// why(invariant): address buckets and credential buckets live in separate bounded maps, so invented credentials can only evict other credential buckets, never a live address bucket; a full map drops its oldest key, which only hands a caller more room.
export function createRateLimiter(): RateLimiter {
  const addressBuckets = new Map<string, Bucket>()
  const credentialBuckets = new Map<string, Bucket>()
  return {
    take(key, limit, windowMs, now) {
      const buckets = key.startsWith('a:') || key.startsWith('b:') ? addressBuckets : credentialBuckets
      let examined = 0
      for (const [k, b] of buckets) {
        if (examined++ >= SWEEP_BATCH || b.resetAt > now) break
        buckets.delete(k)
      }
      const existing = buckets.get(key)
      if (!existing || existing.resetAt <= now) {
        buckets.delete(key)
        if (buckets.size >= MAX_TRACKED_KEYS) {
          const oldest = buckets.keys().next()
          if (!oldest.done) buckets.delete(oldest.value)
        }
        buckets.set(key, { count: 1, resetAt: now + windowMs })
        return 0
      }
      existing.count += 1
      return existing.count > limit ? Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) : 0
    },
    size: () => addressBuckets.size + credentialBuckets.size,
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

// why(invariant): the same name nuxt-oidc-auth reads its user session from (configured cookieName, else its default); its __Host-oidc and oidc cookies are short login-transaction cookies and are not a sign-in.
export function sessionCookieName(event: H3Event): string {
  const configured = useRuntimeConfig(event).oidc?.session?.cookieName
  return typeof configured === 'string' && configured.length > 0 ? configured : DEFAULT_SESSION_COOKIE
}

// why(security): a presented credential only selects a bucket; it is never trusted, so a forged one still counts against the per-address ceiling.
export function presentedCredentialKey(event: H3Event): string | null {
  const value = getCookie(event, sessionCookieName(event))
  if (value) return `s:${digest(value)}`
  const auth = getHeader(event, 'authorization')
  if (auth) return `t:${digest(auth)}`
  return null
}

// why(security): these take no session or bearer, so a header sent with one is made up and must not buy the signed-in budget. /api/v1/meta stays out: every signed-in page reads it, and a whole office can share one address.
const NO_CREDENTIAL_PATHS = [
  '/api/v1/oauth/register',
  '/api/v1/oauth/token',
  '/api/v1/oauth/revoke',
  '/api/v1/plugin/',
  '/api/v1/setup/',
  '/api/v1/mail/stop',
  '/.well-known/',
  '/auth/entra/login',
  '/auth/entra/callback',
]

export function takesNoCredential(path: string): boolean {
  const pathname = path.split('?')[0]!
  return NO_CREDENTIAL_PATHS.some((p) => (p.endsWith('/') ? pathname.startsWith(p) : pathname === p || pathname.startsWith(`${p}/`)))
}

// why(invariant): settings are read once at startup and counts live in this replica's memory, so every limit applies per replica.
const startupConfig = readRateLimitConfig()
const limiter = createRateLimiter()

export function enforceRequestRateLimit(
  event: H3Event,
  config: RateLimitConfig = startupConfig,
  now: number = Date.now(),
  store: RateLimiter = limiter,
): void {
  const address = rateLimitAddress(clientAddress(event) ?? '')
  const credential = event.context.takesNoCredential || takesNoCredential(event.path) ? null : presentedCredentialKey(event)
  let retryAfter: number
  if (credential) {
    retryAfter = store.take(`b:${address}`, config.signedInPerAddress, config.windowMs, now)
    if (retryAfter === 0) retryAfter = store.take(credential, config.signedIn, config.windowMs, now)
  } else {
    retryAfter = store.take(`a:${address}`, config.anonymous, config.windowMs, now)
  }
  if (retryAfter > 0) {
    setHeader(event, 'Retry-After', retryAfter)
    throw createError({ statusCode: 429, statusMessage: 'Too Many Requests' })
  }
}
