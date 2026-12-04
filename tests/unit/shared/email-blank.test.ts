// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { canonicaliseEmail } from '../../../shared/identity/email'
import { classifyBillingLane } from '../../../server/workers/azure-monitor-reader'

describe('canonicaliseEmail blank result', () => {
  it.each([null, undefined, '', '   ', '\t\n'])('is the empty string for %j, meaning no address', (raw) => {
    expect(canonicaliseEmail(raw)).toBe('')
  })

  it('trims and lowercases a real address', () => {
    expect(canonicaliseEmail('  Dev@example.com ')).toBe('dev@example.com')
  })
})

describe('classifyBillingLane with no address', () => {
  it.each([undefined, '', '   '])('is unknown for %j even when the enterprise set holds a blank', (email) => {
    expect(classifyBillingLane(email, new Set(['']))).toBe('unknown')
  })

  it('is self-billed for an address outside the enterprise set', () => {
    expect(classifyBillingLane('dev@example.com', new Set(['other@example.com']))).toBe('self-billed')
  })
})
