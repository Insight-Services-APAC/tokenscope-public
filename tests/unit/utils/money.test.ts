// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { formatUsd } from '../../../app/utils/money'

describe('formatUsd', () => {
  it('never renders a POSITIVE amount as $0.00', () => {
    expect(formatUsd(0.004)).toBe('< $0.01')
    expect(formatUsd(0.0001)).toBe('< $0.01')
  })

  it('renders a genuine zero as $0.00', () => {
    expect(formatUsd(0)).toBe('$0.00')
  })

  it('rounds to cents above the threshold', () => {
    expect(formatUsd(0.005)).toBe('$0.01')
    expect(formatUsd(15037.53)).toBe('$15,037.53')
  })

  it('handles a negative amount without the sub-cent rule', () => {
    expect(formatUsd(-12.5)).toBe('-$12.50')
  })
})
