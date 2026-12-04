import { describe, it, expect, afterEach } from 'vitest'
import { createEvent, type H3Event } from 'h3'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { readFileSync } from 'node:fs'
import { getPublicRequestURL, isPublicOriginTrusted } from '../../../server/utils/public-url'
import authServerMetadataHandler from '../../../server/routes/.well-known/oauth-authorization-server.get'
import { handleProtectedResourceMetadata } from '../../../server/routes/.well-known/oauth-protected-resource/handler'

function makeEvent(headers: Record<string, string>): H3Event {
  const req = new IncomingMessage(new Socket())
  req.method = 'GET'
  req.url = '/api/v1/setup/redeem'
  req.headers.host = 'ca-tokenscope-sandbox-aue.example.azurecontainerapps.io'
  Object.assign(req.headers, headers)
  return createEvent(req, new ServerResponse(req))
}

type CallableHandler = (event: H3Event) => unknown
type WrappedHandler = CallableHandler & { handler?: CallableHandler }
function unwrap(h: unknown): CallableHandler {
  const wrapped = h as WrappedHandler
  return wrapped.handler ?? wrapped
}

const ORIGINAL = process.env.AZURE_FRONT_DOOR_ID
const ORIGINAL_PINNED = process.env.APP_PUBLIC_ORIGIN
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.AZURE_FRONT_DOOR_ID
  else process.env.AZURE_FRONT_DOOR_ID = ORIGINAL
  if (ORIGINAL_PINNED === undefined) delete process.env.APP_PUBLIC_ORIGIN
  else process.env.APP_PUBLIC_ORIGIN = ORIGINAL_PINNED
})

describe('getPublicRequestURL', () => {
  it('behind Front Door, uses X-Forwarded-Host/Proto (the public FD host, not the CA FQDN)', () => {
    process.env.AZURE_FRONT_DOOR_ID = 'b0f4f6c8-1a2b-4c3d-9e8f-abcdef012345'
    const url = getPublicRequestURL(
      makeEvent({
        'x-forwarded-host': 'ep-tokenscope.z03.azurefd.net',
        'x-forwarded-proto': 'https',
      }),
    )
    expect(url.origin).toBe('https://ep-tokenscope.z03.azurefd.net')
  })

  it('NOT behind Front Door, ignores X-Forwarded-Host (anti-spoof) and uses the request Host', () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    const url = getPublicRequestURL(makeEvent({ 'x-forwarded-host': 'evil.attacker.example' }))
    expect(url.origin).toBe('https://ca-tokenscope-sandbox-aue.example.azurecontainerapps.io')
    expect(url.origin).not.toContain('evil.attacker.example')
  })

  it('non-AFD, no APP_PUBLIC_ORIGIN, but a real X-Forwarded-Proto: https header (platform ingress terminates TLS even pre-Front-Door) → origin scheme is https', () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    const url = getPublicRequestURL(makeEvent({ 'x-forwarded-proto': 'https' }))
    expect(url.protocol).toBe('https:')
    expect(url.host).toBe('ca-tokenscope-sandbox-aue.example.azurecontainerapps.io')
  })

  it('behind Front Door, a multi-hop X-Forwarded-Host resolves to the TRUSTED (last) hop, never hop 1', () => {
    process.env.AZURE_FRONT_DOOR_ID = 'b0f4f6c8-1a2b-4c3d-9e8f-abcdef012345'
    const url = getPublicRequestURL(
      makeEvent({
        'x-forwarded-host': 'evil.example, real.host',
        'x-forwarded-proto': 'https',
      }),
    )
    expect(url.host).toBe('real.host')
    expect(url.origin).not.toContain('evil.example')
  })

  describe('APP_PUBLIC_ORIGIN (pinned origin module)', () => {
    it('pins scheme+host from config and keeps the request path+query', () => {
      delete process.env.AZURE_FRONT_DOOR_ID
      process.env.APP_PUBLIC_ORIGIN = 'https://tokenscope.example.com'
      const url = getPublicRequestURL(makeEvent({}))
      expect(url.origin).toBe('https://tokenscope.example.com')
      expect(url.pathname).toBe('/api/v1/setup/redeem')
    })

    it('wins over a REWRITTEN Host header (proxy that rewrites Host still resolves the public origin)', () => {
      delete process.env.AZURE_FRONT_DOOR_ID
      process.env.APP_PUBLIC_ORIGIN = 'https://tokenscope.example.com'
      const url = getPublicRequestURL(
        makeEvent({ host: 'ca-tokenscope-example.internal.azurecontainerapps.io' }),
      )
      expect(url.origin).toBe('https://tokenscope.example.com')
    })

    it('takes precedence over AZURE_FRONT_DOOR_ID when both are set', () => {
      process.env.AZURE_FRONT_DOOR_ID = 'b0f4f6c8-1a2b-4c3d-9e8f-abcdef012345'
      process.env.APP_PUBLIC_ORIGIN = 'https://tokenscope.example.com'
      const url = getPublicRequestURL(
        makeEvent({
          'x-forwarded-host': 'ep-tokenscope.z03.azurefd.net',
          'x-forwarded-proto': 'https',
        }),
      )
      expect(url.origin).toBe('https://tokenscope.example.com')
    })

    it('a malformed APP_PUBLIC_ORIGIN fails SAFE — ignored, falls back to request Host', () => {
      delete process.env.AZURE_FRONT_DOOR_ID
      process.env.APP_PUBLIC_ORIGIN = 'not a url'
      const url = getPublicRequestURL(makeEvent({}))
      expect(url.origin).toBe('https://ca-tokenscope-sandbox-aue.example.azurecontainerapps.io')
    })
  })
})

describe('.well-known OAuth metadata handlers — Vary + Cache-Control (cache-poisoning backstop)', () => {
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.AZURE_FRONT_DOOR_ID
    else process.env.AZURE_FRONT_DOOR_ID = ORIGINAL
    if (ORIGINAL_PINNED === undefined) delete process.env.APP_PUBLIC_ORIGIN
    else process.env.APP_PUBLIC_ORIGIN = ORIGINAL_PINNED
  })

  function varyOrNonPublicCacheControl(res: ServerResponse): void {
    const vary = res.getHeader('vary')
    const cacheControl = String(res.getHeader('cache-control') ?? '')
    const hasVary = typeof vary === 'string' && /x-forwarded-host/i.test(vary)
    const nonPublicCache = !/(^|,)\s*public\s*(,|$)/i.test(cacheControl)
    expect(hasVary || nonPublicCache).toBe(true)
  }

  it('oauth-authorization-server.get.ts emits a Vary covering the forwarded-host headers (or a non-public Cache-Control)', async () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    const event = makeEvent({})
    await unwrap(authServerMetadataHandler)(event)
    varyOrNonPublicCacheControl(event.node.res as ServerResponse)
  })

  it('oauth-protected-resource/handler.ts emits a Vary covering the forwarded-host headers (or a non-public Cache-Control)', () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    const event = makeEvent({})
    handleProtectedResourceMetadata(event)
    varyOrNonPublicCacheControl(event.node.res as ServerResponse)
  })

  it('a pinned APP_PUBLIC_ORIGIN makes the body independent of an injected X-Forwarded-Host', async () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    process.env.APP_PUBLIC_ORIGIN = 'https://tokenscope.example.com'
    const event = makeEvent({ 'x-forwarded-host': 'evil.attacker.example' })
    const body = (await unwrap(authServerMetadataHandler)(event)) as { issuer: string }
    expect(body.issuer).toBe('https://tokenscope.example.com')
    expect(body.issuer).not.toContain('evil.attacker.example')
  })
})

describe('X-Forwarded-Proto is honoured ONLY behind a trusted proxy chain (PR #204 review)', () => {
  it('a spoofed http X-Forwarded-Proto cannot DOWNGRADE the origin off the trusted chain', () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    const url = getPublicRequestURL(
      makeEvent({ host: 'tokenscope.example.com', 'x-forwarded-proto': 'http' }),
    )
    expect(url.protocol).toBe('https:')
  })

  it('a non-loopback host with no proxy config still resolves https, not the container scheme', () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    const url = getPublicRequestURL(makeEvent({ host: 'tokenscope.example.com' }))
    expect(url.protocol).toBe('https:')
  })

  it('loopback stays http — the one structural local-dev signal', () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    const url = getPublicRequestURL(makeEvent({ host: 'localhost:3450' }))
    expect(url.protocol).toBe('http:')
    expect(url.host).toBe('localhost:3450')
  })
})

describe('isPublicOriginTrusted — may this origin be handed to a client as a secret destination?', () => {

  it('trusts a pinned APP_PUBLIC_ORIGIN regardless of the Host header', () => {
    delete process.env.AZURE_FRONT_DOOR_ID
    process.env.APP_PUBLIC_ORIGIN = 'https://tokenscope.example.com'
    expect(isPublicOriginTrusted(makeEvent({ host: 'attacker.example' }))).toBe(true)
  })

  it('trusts the origin behind Front Door', () => {
    delete process.env.APP_PUBLIC_ORIGIN
    process.env.AZURE_FRONT_DOOR_ID = 'b0f4f6c8-1a2b-4c3d-9e8f-abcdef012345'
    expect(isPublicOriginTrusted(makeEvent({ 'x-forwarded-host': 'ep.z03.azurefd.net' }))).toBe(
      true,
    )
  })

  it('does NOT trust a Front-Door deployment when the request carries no forwarded host', () => {
    //
    delete process.env.APP_PUBLIC_ORIGIN
    process.env.AZURE_FRONT_DOOR_ID = 'b0f4f6c8-1a2b-4c3d-9e8f-abcdef012345'
    expect(isPublicOriginTrusted(makeEvent({ host: 'attacker.example' }))).toBe(false)
    expect(
      isPublicOriginTrusted(
        makeEvent({ host: 'ca-tokenscope-sandbox-aue.internal.azurecontainerapps.io' }),
      ),
    ).toBe(false)
  })

  it('trusts loopback, so local dev is not gratuitously broken', () => {
    delete process.env.APP_PUBLIC_ORIGIN
    delete process.env.AZURE_FRONT_DOOR_ID
    expect(isPublicOriginTrusted(makeEvent({ host: 'localhost:3450' }))).toBe(true)
    expect(isPublicOriginTrusted(makeEvent({ host: '127.0.0.1:3450' }))).toBe(true)
  })

  it('does NOT trust an arbitrary Host when unpinned and not behind Front Door', () => {
    delete process.env.APP_PUBLIC_ORIGIN
    delete process.env.AZURE_FRONT_DOOR_ID
    expect(isPublicOriginTrusted(makeEvent({ host: 'attacker.example' }))).toBe(false)
  })

  it('does NOT trust the internal Container Apps FQDN', () => {
    delete process.env.APP_PUBLIC_ORIGIN
    delete process.env.AZURE_FRONT_DOOR_ID
    expect(
      isPublicOriginTrusted(
        makeEvent({ host: 'ca-tokenscope-sandbox-aue.internal.azurecontainerapps.io' }),
      ),
    ).toBe(false)
  })
})

describe('the trusted-origin gate is actually applied at its call sites', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\s+/g, ' ')

  it('the MCP route hands the public origin to the server factory only when trusted', () => {
    const src = read('../../../server/api/v1/mcp/[...].ts')
    // why(invariant): the origin travels in authInfo.extra and the factory reads it back, so the gate sits where the extra is built.
    expect(src).toMatch(/\.\.\.\(isPublicOriginTrusted\(event\) \? \{ publicOrigin: publicUrl\.origin \} : \{\}\)/)
    expect(src).toMatch(/createMcpServer\( undefined, typeof ctx\.authInfo\?\.extra\?\.publicOrigin === 'string'/)
  })

  it('no route hands getPublicRequestURL(...).origin to createMcpServer unguarded', () => {
    const src = read('../../../server/api/v1/mcp/[...].ts')
    expect(src).not.toMatch(/createMcpServer\(\s*undefined,\s*publicUrl\.origin\s*\)/)
    const setsAnyOrigin = src.match(/[{,]\s*publicOrigin\s*:/g) ?? []
    const gated = src.match(/isPublicOriginTrusted\(event\) \? \{ publicOrigin: publicUrl\.origin \}/g) ?? []
    expect(gated).toHaveLength(1)
    expect(setsAnyOrigin).toHaveLength(1)
    expect(src).not.toMatch(/extra\.publicOrigin\s*=|\[['"]publicOrigin['"]\]\s*=/)
  })
})
