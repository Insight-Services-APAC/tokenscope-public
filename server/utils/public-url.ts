import { getRequestURL, getRequestHeader, createError, type H3Event } from 'h3'
import consola from 'consola'

let warnedInvalidOrigin = false

function pinnedPublicOrigin(): string | null {
  const raw = process.env.APP_PUBLIC_ORIGIN
  if (!raw) return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('non-http(s) scheme')
    return u.origin
  } catch {
    if (!warnedInvalidOrigin) {
      console.warn(
        `[public-url] APP_PUBLIC_ORIGIN is set but not a valid http(s) origin: "${raw}" — ignoring`,
      )
      warnedInvalidOrigin = true
    }
    return null
  }
}

// why(security): take the LAST X-Forwarded-Host hop (set by Front Door); the first hop is client-supplied.
function trustedForwardedHost(event: H3Event): string | undefined {
  const raw = getRequestHeader(event, 'x-forwarded-host')
  if (!raw) return undefined
  const hops = raw
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)
  return hops.at(-1)
}

export function getPublicRequestURL(event: H3Event): URL {
  const pinned = pinnedPublicOrigin()
  if (pinned) {
    const reqUrl = getRequestURL(event)
    return new URL(reqUrl.pathname + reqUrl.search, pinned)
  }

  const behindFrontDoor = Boolean(process.env.AZURE_FRONT_DOOR_ID)
  const trustedHost = behindFrontDoor ? trustedForwardedHost(event) : undefined
  // why(security): X-Forwarded-Proto is honoured only behind a trusted proxy chain; a spoofed http would downgrade the expected origin.
  const reqUrl = getRequestURL(event, { xForwardedProto: behindFrontDoor })
  if (!behindFrontDoor && !isLoopbackHost(reqUrl.hostname) && reqUrl.protocol !== 'https:') {
    reqUrl.protocol = 'https:'
  }
  if (!trustedHost) return reqUrl
  return new URL(reqUrl.pathname + reqUrl.search, `${reqUrl.protocol}//${trustedHost}`)
}

// why(provider): Container Apps rewrites Host to the platform FQDN; both the app-level and the revision-pinned FQDN are served.
export function platformSelfHosts(): string[] {
  const hosts: string[] = []
  const name = process.env.CONTAINER_APP_NAME
  const suffix = process.env.CONTAINER_APP_ENV_DNS_SUFFIX
  if (name && suffix) hosts.push(`${name}.${suffix}`)
  const revisionFqdn = process.env.CONTAINER_APP_HOSTNAME
  if (revisionFqdn) hosts.push(revisionFqdn)
  for (const extra of (process.env.MCP_ALLOWED_HOSTS ?? '').split(',')) {
    const h = extra.trim()
    if (h) hosts.push(h)
  }
  return hosts
}

function sameAuthority(a: string, b: string): boolean {
  const ca = canonicalAuthority(a)
  const cb = canonicalAuthority(b)
  return ca !== null && ca === cb
}

function canonicalAuthority(host: string): string | null {
  const raw = host.trim()
  if (!raw) return null
  let u: URL
  try {
    u = new URL(`https://${raw}`)
  } catch {
    return null
  }
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null
  if (!u.hostname) return null
  return u.port && u.port !== '443' ? `${u.hostname}:${u.port}` : u.hostname
}

export function selfAddressableHosts(input: {
  publicHost: string
  rawHost?: string | undefined
  behindFrontDoor?: boolean
  platformHosts?: string[]
}): string[] {
  const {
    publicHost,
    rawHost,
    behindFrontDoor = false,
    platformHosts = platformSelfHosts(),
  } = input

  const hosts = [
    ...new Set([publicHost, ...platformHosts, ...(behindFrontDoor && rawHost ? [rawHost] : [])]),
  ].filter(Boolean)

  // why(provider): the MCP SDK compares Host case- and port-sensitively; admit the header verbatim when it is the same authority as a trusted host.
  if (rawHost && !hosts.includes(rawHost) && hosts.some((h) => sameAuthority(h, rawHost))) {
    hosts.push(rawHost)
  }
  return hosts
}

export function isSelfAddressableHost(allowed: string[], rawHost: string | undefined): boolean {
  if (!rawHost) return false
  return allowed.some((h) => sameAuthority(h, rawHost))
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

export function isPublicOriginTrusted(event: H3Event): boolean {
  if (pinnedPublicOrigin()) return true
  // why(security): require the forwarded-host header itself; AZURE_FRONT_DOOR_ID alone only says Front Door is configured.
  if (process.env.AZURE_FRONT_DOOR_ID && trustedForwardedHost(event)) return true
  return isLoopbackHost(getPublicRequestURL(event).hostname)
}

export function trustedPublicOrigin(event: H3Event): string | null {
  const pinned = pinnedPublicOrigin()
  if (pinned) return pinned
  return isPublicOriginTrusted(event) ? getPublicRequestURL(event).origin : null
}

export function assertTrustedPublicOrigin(event: H3Event): void {
  if (isPublicOriginTrusted(event)) return
  consola.error(
    { host: getPublicRequestURL(event).hostname },
    'refusing to act on an untrusted public origin; set APP_PUBLIC_ORIGIN',
  )
  throw createError({
    statusCode: 500,
    statusMessage: 'Server Misconfigured',
    data: {
      type: 'https://tokenscope.example.com/problems/server-misconfigured',
      title: 'Server Misconfigured',
      status: 500,
      detail:
        'This server cannot determine its own public origin, so it will not issue an emit credential that would point at an unreachable host. Set APP_PUBLIC_ORIGIN.',
    },
  })
}
