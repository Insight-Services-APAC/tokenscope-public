// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  rateCardBasis,
  rateCardDay,
  rateCardPeriod,
  rateCardScopeLabel,
  rateCardStatus,
} from '../../../app/utils/rate-card-words'
import { formatLifecycleDays, formatLifecycleHours } from '../../../app/utils/lifecycle-words'
import { cutoverPreview } from '#shared/governance/cutover-status'

describe('rate cards in words', () => {
  it('names the tool, not the key', () => {
    expect(rateCardScopeLabel('anthropic:claude-code')).toBe('Claude Code')
    expect(rateCardScopeLabel('github:copilot')).toBe('Copilot')
    expect(rateCardScopeLabel('plain')).toBe('Plain')
  })

  it('says the period in words and treats the 2099 sentinel as no end date', () => {
    expect(rateCardPeriod('2026-01-01', '2099-01-01')).toBe('From 1 Jan 2026, no end date')
    expect(rateCardPeriod('2026-01-01T00:00:00.000Z', null)).toBe('From 1 Jan 2026, no end date')
    expect(rateCardPeriod('2026-01-01', '2026-12-31')).toBe('1 Jan 2026 to 31 Dec 2026')
    expect(rateCardDay('2026-03-09')).toBe('9 Mar 2026')
    expect(rateCardDay(null)).toBe('no date')
  })

  it('says the price type and status in words', () => {
    expect(rateCardBasis('list')).toBe('List price')
    expect(rateCardBasis('negotiated')).toBe('Negotiated price')
    expect(rateCardBasis('invoice-derived')).toBe('From invoices')
    expect(rateCardStatus('current')).toBe('Current')
  })
})

describe('project lifecycle in words', () => {
  it('uses the singular for one', () => {
    expect(formatLifecycleHours(1)).toBe('1 hour')
    expect(formatLifecycleHours(48)).toBe('48 hours')
    expect(formatLifecycleDays(1)).toBe('1 day')
    expect(formatLifecycleDays(14)).toBe('14 days')
  })
})

describe('the switch preview reads the stored check', () => {
  it('names each account and what it becomes', () => {
    const preview = cutoverPreview({
      computedAt: '2026-11-25T00:00:00Z',
      units: [
        { kind: 'provider_org', id: 'a', provider: 'anthropic', externalRef: 'org-7', verdict: 'billed' },
        { kind: 'provider_enterprise', id: 'b', provider: 'github', externalRef: 'acme', verdict: 'tracked' },
      ],
    })
    expect(preview).toEqual([
      { name: 'Anthropic organisation org-7', verdict: 'billed' },
      { name: 'GitHub enterprise acme', verdict: 'tracked' },
    ])
  })

  it('shows nothing rather than guess when the stored shape is not the expected one', () => {
    expect(cutoverPreview(null)).toEqual([])
    expect(cutoverPreview({ units: 'x' })).toEqual([])
    expect(cutoverPreview({ units: [{ kind: 'provider_org', verdict: 'maybe' }, 7, null] })).toEqual([])
  })
})
