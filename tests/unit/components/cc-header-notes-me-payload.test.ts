// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import CcHeaderNotes from '../../../app/components/reporting/cost-centre/CcHeaderNotes.vue'
import type { ProviderState, ReportCoverageMeta } from '#shared/reports/types'

const mePayloadMeta: { providerStates: ProviderState[]; coverage: ReportCoverageMeta } = {
  providerStates: [
    { vendor: 'anthropic', state: 'settling', settlesAt: '2026-08-30' },
    { vendor: 'usage', state: 'estimated' },
  ] as ProviderState[],
  coverage: { applicable: true, denominator: null, connected: 2, nonConnected: 0, stale: false },
}

const mePayloadSettled: ProviderState[] = [
  { vendor: 'anthropic', state: 'settled', settlesAt: '2026-06-30' },
  { vendor: 'github', state: 'settled', settlesAt: '2026-07-04' },
  { vendor: 'usage', state: 'settled', settlesAt: '2026-07-04' },
] as ProviderState[]

describe('CcHeaderNotes on me payloads — one least-settled word (T12)', () => {
  it('mixed provider states → exactly ONE chip, on the least-settled state', () => {
    const w = mount(CcHeaderNotes, {
      props: { providerStates: mePayloadMeta.providerStates, coverage: mePayloadMeta.coverage },
    })
    const triggers = w.findAll('[data-testid="cc-header-notes-trigger"]')
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.text()).toBe('Estimated')
  })

  it("the popover lists each provider's OWN clock — the me chip row loses no information", () => {
    const w = mount(CcHeaderNotes, {
      props: { providerStates: mePayloadMeta.providerStates },
    })
    const panel = w.find('[data-testid="cc-header-notes-panel"]')
    expect(panel.exists()).toBe(true)
    expect(panel.find('[data-testid="cc-notes-settling-anthropic"]').text()).toContain('Settling')
    expect(panel.find('[data-testid="cc-notes-settling-usage"]').text()).toContain('Estimated')
  })

  it('ALL settled → no settlement chip at all (nothing left to caveat)', () => {
    const w = mount(CcHeaderNotes, { props: { providerStates: mePayloadSettled } })
    expect(w.find('[data-testid="cc-header-notes"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-header-notes-trigger"]').exists()).toBe(false)
  })
})

describe('CcHeaderNotes on me payloads — the coverage chip is independent (T12)', () => {
  it('renders the coverage chip even when every settlement clock has settled', () => {
    const w = mount(CcHeaderNotes, {
      props: { providerStates: mePayloadSettled, coverage: mePayloadMeta.coverage },
    })
    expect(w.find('[data-testid="cc-header-notes"]').exists()).toBe(false)
    expect(w.find('[data-testid="coverage-marker"]').text()).toContain('Coverage unknown')
  })

  it('no coverage leg (older cached payload) → no coverage chip, no crash', () => {
    const w = mount(CcHeaderNotes, {
      props: { providerStates: mePayloadMeta.providerStates, coverage: null },
    })
    expect(w.find('[data-testid="cc-header-notes-trigger"]').text()).toBe('Estimated')
    expect(w.find('[data-testid="coverage-marker"]').exists()).toBe(false)
  })
})
