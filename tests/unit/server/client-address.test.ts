// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { H3Event } from 'h3'
import { clientAddress, readTrustedProxyHops, addressFromForwardedFor, rateLimitAddress } from '../../../server/utils/client-address'

const PEER = '10.0.0.4'
function ev(headers: Record<string, string>, peer: string | null = PEER): H3Event {
  return { node: { req: { headers, socket: { remoteAddress: peer ?? undefined } }, res: {} }, context: {} } as unknown as H3Event
}

afterEach(() => {
  delete process.env.AZURE_FRONT_DOOR_ID
  vi.restoreAllMocks()
})

describe('clientAddress without Front Door', () => {
  const xff = { 'x-forwarded-for': '198.18.0.1, 198.18.0.2, 203.0.113.5' }
  it('0 hops: the socket peer only', () => {
    expect(clientAddress(ev(xff), 0)).toBe(PEER)
  })
  it('1 hop: the last entry', () => {
    expect(clientAddress(ev(xff), 1)).toBe('203.0.113.5')
  })
  it('2 hops: the second from the right; entries to its left are never used', () => {
    expect(clientAddress(ev(xff), 2)).toBe('198.18.0.2')
    expect(clientAddress(ev({ 'x-forwarded-for': 'spoofed, 203.0.113.5' }), 1)).toBe('203.0.113.5')
  })
  it('fewer entries than hops: falls back to the socket peer', () => {
    expect(clientAddress(ev({ 'x-forwarded-for': '203.0.113.5' }), 2)).toBe(PEER)
    expect(clientAddress(ev({}), 1)).toBe(PEER)
  })
  it('the default is 1 hop and ignores x-azure-socketip', () => {
    expect(clientAddress(ev({ ...xff, 'x-azure-socketip': '198.18.9.9' }))).toBe('203.0.113.5')
  })
  it('no peer and no header: null', () => {
    expect(clientAddress(ev({}, null), 0)).toBeNull()
  })
})

describe('clientAddress behind Front Door', () => {
  it('uses the socket address Front Door sets, whatever the hops or forwarded-for', () => {
    process.env.AZURE_FRONT_DOOR_ID = '9a1e0000-0000-4000-8000-000000000001'
    const h = { 'x-forwarded-for': '198.18.0.1', 'x-azure-clientip': '198.18.0.4', 'x-azure-socketip': ' 203.0.113.9 ' }
    expect(clientAddress(ev(h), 1)).toBe('203.0.113.9')
    expect(clientAddress(ev(h), 0)).toBe('203.0.113.9')
  })
})

describe('TRUSTED_PROXY_HOPS', () => {
  it('defaults to 1 when unset or empty', () => {
    expect(readTrustedProxyHops(undefined)).toBe(1)
    expect(readTrustedProxyHops('')).toBe(1)
  })
  it('accepts 0 to 5', () => {
    expect([0, 1, 2, 5].map((n) => readTrustedProxyHops(String(n)))).toEqual([0, 1, 2, 5])
  })
  it('an invalid value falls back to 1 and logs a warning', async () => {
    const { consola } = await import('consola')
    const warn = vi.spyOn(consola, 'warn').mockImplementation(() => undefined)
    for (const bad of ['6', '-1', '1.5', 'two']) expect(readTrustedProxyHops(bad)).toBe(1)
    expect(warn).toHaveBeenCalledTimes(4)
  })
  it('addressFromForwardedFor handles blanks', () => {
    expect(addressFromForwardedFor(undefined, 1)).toBeNull()
    expect(addressFromForwardedFor('a, ', 1)).toBeNull()
  })
})

describe('rateLimitAddress', () => {
  it.each([
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:DB8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
  ])('%s counts as %s', (address, key) => {
    expect(rateLimitAddress(address)).toBe(key)
  })

  it.each(['::ffff:203.0.113.5', '::FFFF:cb00:7105', '0:0:0:0:0:ffff:cb00:7105'])('counts %s as its IPv4 address', (address) => {
    expect(rateLimitAddress(address)).toBe('203.0.113.5')
  })

  it.each(['203.0.113.5', '203.0.113.5:4411', '', 'unknown'])('leaves %s as it is', (address) => {
    expect(rateLimitAddress(address)).toBe(address)
  })
})
