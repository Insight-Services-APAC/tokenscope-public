// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import FinancePeriodControl from '../../../app/components/reporting/FinancePeriodControl.vue'
import { stubServerClock } from '../../helpers/server-clock'

const h = vi.hoisted(() => ({ rs: null as unknown }))
vi.mock('../../../app/composables/useReportState', () => ({ useReportState: () => h.rs }))

let rs: { month: ReturnType<typeof ref>; from: ReturnType<typeof ref>; to: ReturnType<typeof ref>; patch: ReturnType<typeof vi.fn> }
beforeEach(() => {
  rs = { month: ref(null), from: ref(null), to: ref(null), patch: vi.fn() }
  h.rs = rs
})

const quarterOptions = (w: ReturnType<typeof mount>) =>
  w.findAll('optgroup[label="Quarter"] option').map((o) => ({ label: o.text(), value: o.attributes('value') }))

describe('FinancePeriodControl quarters', () => {
  it('with the January default it lists the four calendar quarters before this one, as before', () => {
    stubServerClock('2026-12-08T09:14:00Z')
    expect(quarterOptions(mount(FinancePeriodControl)).map((o) => o.label)).toEqual([
      'Q3 2026 · Jul–Sep',
      'Q2 2026 · Apr–Jun',
      'Q1 2026 · Jan–Mar',
      'Q4 2025 · Oct–Dec',
    ])
  })

  it('with a July start it lists financial quarters from the server calendar', () => {
    stubServerClock('2026-12-08T09:14:00Z', 7)
    expect(quarterOptions(mount(FinancePeriodControl)).map((o) => o.label)).toEqual([
      'Q1 FY27 · Jul–Sep',
      'Q4 FY26 · Apr–Jun',
      'Q3 FY26 · Jan–Mar',
      'Q2 FY26 · Oct–Dec',
    ])
  })

  it('choosing one writes its full range', async () => {
    stubServerClock('2026-12-08T09:14:00Z', 7)
    const w = mount(FinancePeriodControl)
    await w.find('[data-testid="finance-period-select"]').setValue('q:2026-04-01')
    expect(rs.patch).toHaveBeenCalledWith({ from: '2026-04-01', to: '2026-06-30', month: null })
  })
})
