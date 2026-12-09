// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import DateRangeControl from '../../../app/components/reporting/DateRangeControl.vue'
import { quarterToDate, resolveFinancialCalendar } from '../../../shared/reports/financial-year'
import { stubServerClock } from '../../helpers/server-clock'

const currentQuarterRange = (today: string, settled: string) => quarterToDate(resolveFinancialCalendar(today, 1), settled)
const BOUNDARIES = [
  { today: '2026-01-01', settled: '2025-12-31' },
  { today: '2026-04-01', settled: '2026-03-31' },
  { today: '2026-07-01', settled: '2026-06-30' },
  { today: '2026-10-01', settled: '2026-09-30' },
]

describe('currentQuarterRange — never an inverted range', () => {
  it.each(BOUNDARIES)('returns null on the first day of a quarter ($today)', ({ today, settled }) => {
    expect(currentQuarterRange(today, settled)).toBeNull()
  })

  it('returns a real range the moment ONE day has settled inside the quarter', () => {
    expect(currentQuarterRange('2026-07-02', '2026-07-01')).toEqual({
      from: '2026-07-01',
      to: '2026-07-01',
    })
  })

  it('is unchanged mid-quarter — the fix narrows nothing else', () => {
    expect(currentQuarterRange('2026-08-15', '2026-08-14')).toEqual({
      from: '2026-07-01',
      to: '2026-08-14',
    })
  })
})

describe('DateRangeControl — the pill is disabled rather than broken', () => {
  let rs: { month: ReturnType<typeof ref>; from: ReturnType<typeof ref>; to: ReturnType<typeof ref>; patch: ReturnType<typeof vi.fn> }
  beforeEach(() => {
    rs = { month: ref(null), from: ref(null), to: ref(null), patch: vi.fn() }
    vi.stubGlobal('useReportState', () => rs)
  })

  it('on 1 July the quarter pill is disabled, explains itself, and writes NOTHING', async () => {
    stubServerClock('2026-07-01T09:14:00Z')
    const w = mount(DateRangeControl)
    const pill = w.find('[data-testid="date-range-quarter"]')
    expect(pill.attributes('disabled')).toBeDefined()
    expect(pill.attributes('title')).toContain('no completed day yet')
    await pill.trigger('click')
    expect(rs.patch).not.toHaveBeenCalled()
  })

  it('mid-quarter the pill is live and writes the quarter-to-date range', async () => {
    stubServerClock('2026-08-15T09:14:00Z')
    const w = mount(DateRangeControl)
    const pill = w.find('[data-testid="date-range-quarter"]')
    expect(pill.attributes('disabled')).toBeUndefined()
    await pill.trigger('click')
    expect(rs.patch).toHaveBeenCalledWith({ month: null, from: '2026-07-01', to: '2026-08-14' })
  })
})
