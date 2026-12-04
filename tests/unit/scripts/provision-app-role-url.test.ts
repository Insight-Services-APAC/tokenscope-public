// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { BAD_HOST, BAD_PORT, BAD_SCHEME, malformedConnectionUrl } from '../../../drizzle/connection-url'

describe('the runtime URL is checked before the driver sees it', () => {
  it('a string that is not a postgres URL is malformed', () => {
    expect(malformedConnectionUrl('not-a-url')).toBe(BAD_SCHEME)
    expect(malformedConnectionUrl('https://db.example.test/tokenscope')).toBe(BAD_SCHEME)
    expect(malformedConnectionUrl('')).toBe(BAD_SCHEME)
  })

  it('postgres and postgresql URLs pass, including socket, IPv6 and multi-host URLs', () => {
    expect(malformedConnectionUrl('postgres://tokenscope_app:pw@db.example.test:5432/tokenscope?sslmode=require')).toBeNull()
    expect(malformedConnectionUrl('postgresql://u@localhost/tokenscope')).toBeNull()
    expect(malformedConnectionUrl('postgres:///tokenscope?host=/run/postgresql')).toBeNull()
    expect(malformedConnectionUrl('postgres://u:pw@host1:5432,host2:5432/tokenscope')).toBeNull()
    expect(malformedConnectionUrl('postgres://u:pw@[::1]:5432/tokenscope')).toBeNull()
    expect(malformedConnectionUrl('postgres://u:p@ss:w@rd@db.example.test/tokenscope')).toBeNull()
    expect(malformedConnectionUrl('postgres://u:p@localhost,/tokenscope')).toBeNull()
  })

  it('a ?host= parameter is what is checked, as the driver connects to it', () => {
    expect(malformedConnectionUrl('postgres://u:p@unused:abc/tokenscope?host=localhost')).toBeNull()
    expect(malformedConnectionUrl('postgres:///tokenscope?host=localhost:abc')).toBe(BAD_PORT)
    expect(malformedConnectionUrl('postgres:///tokenscope?host=%E0%A4%A')).toBe(BAD_HOST)
  })

  it('a port that is not a number in range is malformed, in any host of the list', () => {
    expect(malformedConnectionUrl('postgres://u@db.example.test:abc/tokenscope')).toBe(BAD_PORT)
    expect(malformedConnectionUrl('postgres://u@db.example.test:70000/tokenscope')).toBe(BAD_PORT)
    expect(malformedConnectionUrl('postgres://u@host1:5432,host2:x1/tokenscope')).toBe(BAD_PORT)
    expect(malformedConnectionUrl('postgres://u@[::1]:abc/tokenscope')).toBe(BAD_PORT)
    expect(malformedConnectionUrl('postgres://u@a:1:2/tokenscope')).toBe(BAD_HOST)
  })

  it('the message never contains the password, even when the @ is missing', () => {
    for (const url of ['postgres://alice:s3cr3t-pw/db', 'postgres://alice:s3cr3t-pw#x@db/tokenscope']) {
      expect(malformedConnectionUrl(url) ?? '').not.toContain('s3cr3t')
    }
  })
})
