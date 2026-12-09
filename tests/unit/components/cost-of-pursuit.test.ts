// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import CostOfPursuit from '../../../app/components/reporting/finance/CostOfPursuit.vue'
import { buildCostOfPursuit, type CostOfPursuit as Table } from '../../../shared/schemas/pursuit-outcome'

const FRAME = { yearLabel: 'FY27', from: '2026-07-01', to: '2026-12-02', settledThrough: '2026-12-02' }
const FULL: Table = buildCostOfPursuit(
  [
    ...Array.from({ length: 6 }, () => ({ outcome: 'won', usageUsd: 701.67 })),
    ...Array.from({ length: 9 }, () => ({ outcome: 'lost', usageUsd: 881.11 })),
    { outcome: 'withdrawn', usageUsd: 320 },
    { outcome: 'withdrawn', usageUsd: 320 },
    { outcome: null, usageUsd: 1000 },
    { outcome: 'not-decided', usageUsd: 150 },
  ],
  FRAME,
)

function mountWith(state: { data?: Table | null; pending?: boolean; error?: unknown }) {
  const execute = vi.fn()
  vi.stubGlobal('useFetch', () => ({
    data: ref(state.data ?? null),
    pending: ref(state.pending ?? false),
    error: ref(state.error ?? null),
    execute,
  }))
  const w = mount(CostOfPursuit, { global: { stubs: { ExportCsvButton: { template: '<button data-testid="export" />' } } } })
  return { w, execute }
}

afterEach(() => vi.unstubAllGlobals())

describe('CostOfPursuit', () => {
  it('shows a loading line, then the four rows with count, usage and mean per pursuit', () => {
    expect(mountWith({ pending: true }).w.find('[data-testid="finance-pursuit-loading"]').exists()).toBe(true)
    const { w } = mountWith({ data: FULL })
    expect(w.text()).toContain('FY27 to date')
    expect(w.find('caption').text()).toContain('by outcome')
    const rows = w.findAll('tbody tr').map((r) => r.findAll('th, td').map((c) => c.text()))
    expect(rows[0]).toEqual(['Won', '6', '$4,210', '$702'])
    expect(rows[1]).toEqual(['Lost', '9', '$7,930', '$881'])
    expect(rows[2]).toEqual(['Withdrawn', '2', '$640', '$320'])
    expect(rows[3]).toEqual(['Still open or not decided', '2', '$1,150', '$575'])
    expect(w.get('[data-testid="finance-pursuit-note"]').text()).toContain('never by person')
    expect(w.find('[data-testid="export"]').exists()).toBe(true)
  })

  it('says so when there are no pursuits, with no table and no export', () => {
    const { w } = mountWith({ data: buildCostOfPursuit([], FRAME) })
    expect(w.find('[data-testid="finance-pursuit-empty"]').exists()).toBe(true)
    expect(w.find('table').exists()).toBe(false)
    expect(w.find('[data-testid="export"]').exists()).toBe(false)
  })

  it('shows the error banner when the read fails', () => {
    expect(mountWith({ error: new Error('boom') }).w.find('[data-testid="fetch-error-banner"]').exists()).toBe(true)
  })
})

describe('CostOfPursuit states', () => {
  it('says there is no completed day yet, with no table and no export', () => {
    const { w } = mountWith({ data: buildCostOfPursuit([], { ...FRAME, to: FRAME.from }, { noCompletedDay: true }) })
    expect(w.get('[data-testid="finance-pursuit-no-day"]').text()).toContain('No completed day yet')
    expect(w.find('table').exists()).toBe(false)
    expect(w.find('[data-testid="export"]').exists()).toBe(false)
  })

  it('shows the unpriced Microsoft note under the table', () => {
    const { w } = mountWith({ data: buildCostOfPursuit([{ outcome: 'won', usageUsd: 10 }], FRAME, { dollarsIncomplete: 'dollars incomplete: no credit price for 2026-10' }) })
    expect(w.get('[data-testid="finance-pursuit-incomplete"]').text()).toContain('no credit price for 2026-10')
  })
})
