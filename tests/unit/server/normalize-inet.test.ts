// why(security): the first X-Forwarded-For hop is client-set; a value Postgres inet rejects throws on the deny-audit insert and loses that row.
import { describe, it, expect } from 'vitest'
import { normalizeInet } from '../../../server/db/audit'

describe('normalizeInet rejects what Postgres would reject', () => {
  it.each([
    '999.999.999.999',
    '256.1.1.1',
    '10.0.0.256',
    'deadbeef',
    'cafe',
    '::::',
    'abcdef',
    '1.2.3.4.5',
    'fe80::1%eth0',
    'fe80::1%1',
  ])('%s is not an address -> null', (bad) => {
    expect(normalizeInet(bad), `${bad} would have thrown on INSERT`).toBeNull()
  })

  it('rejects hostnames and junk', () => {
    for (const v of ['localhost', 'evil.example.com', '', '   ', 'null', '-1']) {
      expect(normalizeInet(v)).toBeNull()
    }
    expect(normalizeInet(null)).toBeNull()
    expect(normalizeInet(undefined)).toBeNull()
  })
})

describe('normalizeInet keeps every real address, port or not', () => {
  it.each([
    ['10.0.0.1', '10.0.0.1'],
    ['10.0.0.1:443', '10.0.0.1'],
    ['10.80.12.36:46306', '10.80.12.36'], // the shape dev's WAF actually sends
    ['::1', '::1'],
    ['[::1]', '::1'],
    ['[::1]:443', '::1'],
    ['2001:db8::8a2e:370:7334', '2001:db8::8a2e:370:7334'],
    ['  10.0.0.1  ', '10.0.0.1'],
    ['[::ffff:192.0.2.1]:443', '::ffff:192.0.2.1'],
    ['[::ffff:192.0.2.1]', '::ffff:192.0.2.1'],
    ['::ffff:192.0.2.1', '::ffff:192.0.2.1'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeInet(input)).toBe(expected)
  })
})
