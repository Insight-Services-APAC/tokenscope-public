// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import CcHeaderNotes from '../../../app/components/reporting/cost-centre/CcHeaderNotes.vue'
import ScopeCostCentreView from '../../../app/components/reporting/ScopeCostCentreView.vue'
import { PLACEMENT_NOTE } from '../../../app/components/reporting/lane-captions'
import type { CostCentreReport } from '../../../app/components/reporting/cost-centre/cost-centre-view-types'
import type { ProviderState, ReportCoverageMeta } from '#shared/reports/types'

const COVERAGE_UNKNOWN_SENTENCE =
  "We could not count this company's GitHub organisations, so we cannot say how many of them this figure covers."

function provider(
  vendor: string,
  state: ProviderState['state'],
  settlesAt?: string,
): ProviderState {
  return { vendor: vendor as ProviderState['vendor'], state, settlesAt, closeRun: false }
}

const coverageUnknown: ReportCoverageMeta = {
  applicable: true,
  denominator: null,
  connected: 2,
  nonConnected: 0,
  stale: false,
}

const mixedStates: ProviderState[] = [
  provider('anthropic', 'settling', '2026-08-30'),
  provider('usage', 'estimated'),
]

const allSettled: ProviderState[] = [
  provider('anthropic', 'settled', '2026-06-30'),
  provider('github', 'settled', '2026-07-04'),
  provider('usage', 'settled', '2026-07-04'),
]

describe('CcHeaderNotes — design test 24: the least-settled aggregate (r1-M5)', () => {
  it('providers in DIFFERENT states → ONE chip, on the least-settled state', () => {
    const w = mount(CcHeaderNotes, { props: { providerStates: mixedStates } })
    const triggers = w.findAll('[data-testid="cc-header-notes-trigger"]')
    expect(triggers).toHaveLength(1)
    expect(triggers[0]!.text()).toBe('Estimated')
  })

  it('the popover lists each provider\'s OWN clock, exactly as the three chips rendered it', () => {
    const w = mount(CcHeaderNotes, { props: { providerStates: mixedStates } })
    const panel = w.find('[data-testid="cc-header-notes-panel"]')
    expect(panel.exists()).toBe(true)
    const anthropic = panel.find('[data-testid="cc-notes-settling-anthropic"]')
    expect(anthropic.exists()).toBe(true)
    expect(anthropic.text()).toContain('Anthropic')
    expect(anthropic.text()).toContain('Settling')
    expect(anthropic.text()).toContain('provisional until 30 Aug 2026')
    const usage = panel.find('[data-testid="cc-notes-settling-usage"]')
    expect(usage.exists()).toBe(true)
    expect(usage.text()).toContain('Usage')
    expect(usage.text()).toContain('Estimated')
    expect(usage.text()).toContain('month in progress')
  })

  it("'settling' beside 'settled' → the chip reads Settling (the ladder, not a binary)", () => {
    const w = mount(CcHeaderNotes, {
      props: { providerStates: [provider('anthropic', 'settled'), provider('usage', 'settling', '2026-09-04')] },
    })
    expect(w.find('[data-testid="cc-header-notes-trigger"]').text()).toBe('Settling')
  })

  it('ALL settled → no settlement chip at all', () => {
    const w = mount(CcHeaderNotes, { props: { providerStates: allSettled } })
    expect(w.find('[data-testid="cc-header-notes"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-header-notes-trigger"]').exists()).toBe(false)
  })

  it('no provider states at all → no settlement chip', () => {
    const w = mount(CcHeaderNotes, { props: { providerStates: [] } })
    expect(w.find('[data-testid="cc-header-notes"]').exists()).toBe(false)
  })
})

describe('CcHeaderNotes — the coverage caveat stays its own compact chip (D8b)', () => {
  it('renders the pill with the sentence in its TOOLTIP, never inline', () => {
    const w = mount(CcHeaderNotes, {
      props: { providerStates: mixedStates, coverage: coverageUnknown },
    })
    const marker = w.find('[data-testid="coverage-marker"]')
    expect(marker.exists()).toBe(true)
    expect(marker.text()).toContain('Coverage unknown')
    expect(marker.attributes('title')).toBe(COVERAGE_UNKNOWN_SENTENCE)
    expect(w.find('[data-testid="coverage-marker-sr"]').text()).toBe(COVERAGE_UNKNOWN_SENTENCE)
    expect(w.text().split(COVERAGE_UNKNOWN_SENTENCE).length - 1).toBe(1)
  })

  it('renders INDEPENDENTLY of the settlement chip — all settled cannot hide an unclaimed denominator', () => {
    const w = mount(CcHeaderNotes, {
      props: { providerStates: allSettled, coverage: coverageUnknown },
    })
    expect(w.find('[data-testid="cc-header-notes"]').exists()).toBe(false)
    expect(w.find('[data-testid="coverage-marker"]').text()).toContain('Coverage unknown')
  })
})

const meta = {
  month: '2026-07',
  monthFloor: '2026-01',
  asOfDate: '2026-07-10',
  providerStates: mixedStates,
  coverage: coverageUnknown,
  scope: 'cost-centre' as const,
}

function makeReport(): CostCentreReport {
  return {
    meta,
    laneNote:
      'Business Unit burn is usage on the projects each Business Unit leads. Pooled Copilot usage with no Business Unit is excluded here and shown in the finance drill.',
    cards: [
      { id: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra', burnUsd: 120, chargeUsd: 90, allocationUsd: 100, utilisation: 1.2, exhaustionDate: null, forecast: null, asOfDate: '2026-07-10' },
      { id: 'b', code: 'b', displayName: 'Practice B', regionCode: 'rb', burnUsd: 85, chargeUsd: 60, allocationUsd: 100, utilisation: 0.85, exhaustionDate: null, forecast: null, asOfDate: '2026-07-10' },
    ],
    summary: {
      totalBurnUsd: 205,
      totalAllocationUsd: 200,
      countOverBudget: 1,
      countNearBudget: 1,
      countOnTrack: 0,
      countNotStarted: 0,
      countNoAllocation: 0,
      asOfDate: '2026-07-10',
    },
  }
}

const global = {
  stubs: {
    DateRangeControl: true,
    ClientOnly: { template: '<div><slot /></div>' },
    VChart: true,
  },
}

const baseProps = {
  report: makeReport(),
  drill: null,
  isDrill: false,
  pending: false,
  drillPending: false,
  exportParams: {},
  exportFilename: 'x.csv',
  budgetsExportParams: {},
  budgetsExportFilename: 'x.csv',
  peopleExportParams: {},
  peopleExportFilename: 'x.csv',
}

function mountView() {
  vi.stubGlobal('useReportState', () => ({ lane: ref('usage') }))
  return mount(ScopeCostCentreView, { global, props: baseProps })
}

afterEach(() => vi.unstubAllGlobals())

describe('ScopeCostCentreView — the top layer carries the collapse (D8b wiring)', () => {
  it('ONE least-settled settlement chip; the old three chip+text pairs are gone from the header', () => {
    const w = mountView()
    expect(w.find('[data-testid="cc-header-notes-trigger"]').text()).toBe('Estimated')
    expect(w.find('[data-testid="cc-settling-anthropic"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-settling-usage"]').exists()).toBe(false)
    const all = w.findAll('[data-testid^="cc-notes-settling-"]')
    const inPanel = w.find('[data-testid="cc-header-notes-panel"]').findAll('[data-testid^="cc-notes-settling-"]')
    expect(all).toHaveLength(2)
    expect(inPanel).toHaveLength(all.length)
  })

  it('all providers settled → the view shows NO settlement chip', () => {
    vi.stubGlobal('useReportState', () => ({ lane: ref('usage') }))
    const report = { ...makeReport(), meta: { ...meta, providerStates: allSettled } }
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report } })
    expect(w.find('[data-testid="cc-header-notes"]').exists()).toBe(false)
  })

  it('the removed prose no longer renders; the tooltip-preserved prose rides the popover', () => {
    const w = mountView()
    const text = w.text()

    expect(w.find('[data-testid="cc-lane-note"]').exists()).toBe(false)
    expect(text).not.toContain('Business Unit burn is usage on the projects each Business Unit leads')
    expect(text).not.toContain('shown in the finance drill')

    expect(w.find('[data-testid="coverage-marker"]').attributes('title')).toBe(COVERAGE_UNKNOWN_SENTENCE)
    const srNode = w.find('[data-testid="coverage-marker-sr"]')
    expect(srNode.classes()).toContain('sr-only')
    expect(srNode.text()).toBe(COVERAGE_UNKNOWN_SENTENCE)
    expect(text.split(COVERAGE_UNKNOWN_SENTENCE).length - 1).toBe(1)

    const panel = w.find('[data-testid="cc-header-notes-panel"]')
    expect(panel.find('[data-testid="cc-notes-placement"]').text()).toBe(PLACEMENT_NOTE)
    expect(text.split(PLACEMENT_NOTE)).toHaveLength(2)
    expect(text).not.toContain('point-in-time')

    expect(w.find('[data-testid="lane-toggle"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-caption"]').exists()).toBe(false)
    expect(panel.find('[data-testid="cc-notes-lane-caption"]').text()).toContain('Provider usage truth')
    expect(text.split('Provider usage truth')).toHaveLength(2)
  })
})
