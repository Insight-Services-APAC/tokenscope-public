import { describe, it, expect } from 'vitest'
import { emailKey, normaliseEmailForKey } from '../../../server/identity/person-key'

const SECRET = Buffer.from('a'.repeat(48))
const OTHER = Buffer.from('b'.repeat(48))

describe('person key', () => {
  it('is stable for the same email and secret', () => {
    expect(emailKey('ana@example.test', SECRET)).toBe(emailKey('ana@example.test', SECRET))
  })

  it('ignores case and surrounding spaces', () => {
    expect(emailKey('  Ana@Example.TEST ', SECRET)).toBe(emailKey('ana@example.test', SECRET))
    expect(normaliseEmailForKey('  Ana@Example.TEST ')).toBe('ana@example.test')
  })

  it('differs for a different email', () => {
    expect(emailKey('ana@example.test', SECRET)).not.toBe(emailKey('bob@example.test', SECRET))
  })

  it('differs for a different secret, so a rotated key stops matching', () => {
    expect(emailKey('ana@example.test', SECRET)).not.toBe(emailKey('ana@example.test', OTHER))
  })

  it('is a 64 character hex string that does not contain the email', () => {
    const k = emailKey('ana@example.test', SECRET)
    expect(k).toMatch(/^[0-9a-f]{64}$/)
    expect(k).not.toContain('ana')
  })
})
