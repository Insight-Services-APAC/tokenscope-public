import { createHmac } from 'node:crypto'
import { areStaticBearerAllowed } from '../../shared/env/deploy-env'

export interface ObOResult {
  bearer: string
  expiresInSeconds: number
}

export type AccessTokenLike = { token: string; expiresOnTimestamp: number }
export type GetTokenFn = (scope: string) => Promise<AccessTokenLike>

const AZURE_MONITOR_INGEST_SCOPE =
  process.env.NUXT_AZURE_MONITOR_INGEST_SCOPE ?? 'https://monitor.azure.com/.default'

// why(security): only the narrow ingest scope keeps the app-MI bearer publish-only; any other scope is refused (fail closed).
export function assertAzureMonitorIngestScope(scope: string): void {
  let url: URL
  try {
    url = new URL(scope)
  } catch {
    throw new Error(`NUXT_AZURE_MONITOR_INGEST_SCOPE is not a valid URL: "${scope}"`)
  }
  const ok =
    url.protocol === 'https:' &&
    /^monitor\.azure\.[a-z]{2,}$/.test(url.hostname) &&
    url.pathname === '/.default'
  if (!ok) {
    throw new Error(
      'Refusing to mint a client Azure Monitor bearer: NUXT_AZURE_MONITOR_INGEST_SCOPE must be the ' +
        `ingest audience (https://monitor.azure.<tld>/.default), got "${scope}". A non-ingest scope ` +
        'would hand clients a read-capable token (the app MI also holds Log Analytics Reader).',
    )
  }
}

const REFRESH_SKEW_MS = 5 * 60 * 1000
let cached: { bearer: string; expiresAtMs: number } | null = null
let inFlight: Promise<{ bearer: string; expiresAtMs: number }> | null = null

export function _resetAzureMonitorBearerCache(): void {
  cached = null
  inFlight = null
}

function jwtExpMs(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: number }
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null
  } catch {
    return null
  }
}

async function managedIdentityGetToken(scope: string): Promise<AccessTokenLike> {
  const { ManagedIdentityCredential } = await import('@azure/identity')
  const clientId = process.env.NUXT_AZURE_MI_CLIENT_ID
  const cred = clientId
    ? new ManagedIdentityCredential({ clientId })
    : new ManagedIdentityCredential()
  const tok = await cred.getToken(scope)
  if (!tok) throw new Error('ManagedIdentityCredential.getToken returned null (no MI on this compute?)')
  return { token: tok.token, expiresOnTimestamp: tok.expiresOnTimestamp }
}

function mockBearer(opts: { principalOid: string; sessionId: string }): ObOResult {
  const seed = `${opts.principalOid}|${opts.sessionId}`
  const bearer =
    'mock-monitor-bearer-' +
    createHmac('sha256', 'tokenscope-obo-mock').update(seed).digest('hex').slice(0, 32)
  return { bearer, expiresInSeconds: 3600 }
}

export async function mintAzureMonitorBearer(opts: {
  principalOid: string
  sessionId: string
  getToken?: GetTokenFn
  now?: number
}): Promise<ObOResult> {
  const now = opts.now ?? Date.now()

  if (process.env.NUXT_AZURE_MONITOR_AUTH === 'static') {
    // why(security): static mode hands a real Azure token to clients; allowed only on demo-capable envs unless explicitly overridden.
    if (!areStaticBearerAllowed() && process.env.NUXT_ALLOW_STATIC_BEARER !== '1') {
      throw new Error(
        'NUXT_AZURE_MONITOR_AUTH=static is refused off a demo-capable env (set NUXT_ALLOW_STATIC_BEARER=1 to override for a controlled test)',
      )
    }
    const bearer = process.env.NUXT_AZURE_MONITOR_STATIC_BEARER
    if (!bearer) throw new Error('NUXT_AZURE_MONITOR_AUTH=static but NUXT_AZURE_MONITOR_STATIC_BEARER is unset')
    const expMs = jwtExpMs(bearer)
    const expiresInSeconds = expMs ? Math.max(1, Math.floor((expMs - REFRESH_SKEW_MS - now) / 1000)) : 600
    return { bearer, expiresInSeconds }
  }
  if (process.env.NUXT_AZURE_MONITOR_AUTH !== 'mi') {
    return mockBearer(opts)
  }
  assertAzureMonitorIngestScope(AZURE_MONITOR_INGEST_SCOPE)
  if (cached && now < cached.expiresAtMs) {
    return { bearer: cached.bearer, expiresInSeconds: Math.max(1, Math.floor((cached.expiresAtMs - now) / 1000)) }
  }
  if (!inFlight) {
    const getToken = opts.getToken ?? managedIdentityGetToken
    inFlight = (async () => {
      const { token, expiresOnTimestamp } = await getToken(AZURE_MONITOR_INGEST_SCOPE)
      const expiresAtMs = Math.max(now + 1000, expiresOnTimestamp - REFRESH_SKEW_MS)
      cached = { bearer: token, expiresAtMs }
      return cached
    })().finally(() => {
      inFlight = null
    })
  }
  const fresh = await inFlight
  return { bearer: fresh.bearer, expiresInSeconds: Math.max(1, Math.floor((fresh.expiresAtMs - now) / 1000)) }
}
