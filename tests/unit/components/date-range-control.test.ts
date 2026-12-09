// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import DateRangeControl from '../../../app/components/reporting/DateRangeControl.vue'
import { stubServerClock } from '../../helpers/server-clock'

function makeRs() {
  return { month: ref<string | null>(null), from: ref<string | null>(null), to: ref<string | null>(null), patch: vi.fn() }
}
let rs: ReturnType<typeof makeRs>
let clock: ReturnType<typeof stubServerClock>

const TODAY = '2026-08-15'
const SETTLED = '2026-08-14'
const LAST_COMPLETE_MONTH = '2026-07'
const CURRENT_MONTH = '2026-08'
const QUARTER_START = '2026-07-01'

beforeEach(() => {
  rs = makeRs()
  vi.stubGlobal('useReportState', () => rs)
  clock = stubServerClock(`${TODAY}T09:14:00Z`)
})

describe('DateRangeControl', () => {
  it('clicking "Custom" OPENS the editor without re-windowing the report (F8)', async () => {
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-editor"]').exists()).toBe(false)
    await w.find('[data-testid="date-range-custom"]').trigger('click')
    expect(w.find('[data-testid="date-range-editor"]').exists()).toBe(true)
    expect(rs.patch).not.toHaveBeenCalled()
  })

  it('"This month" clears month + range in one patch (→ the scope default)', async () => {
    rs.month.value = '2026-05'
    const w = mount(DateRangeControl)
    await w.find('[data-testid="date-range-month"]').trigger('click')
    expect(rs.patch).toHaveBeenCalledWith({ month: null, from: null, to: null })
  })

  it('"Last month" selects the last COMPLETE month via ?month (so MoM still works)', async () => {
    const w = mount(DateRangeControl)
    await w.find('[data-testid="date-range-lastMonth"]').trigger('click')
    expect(rs.patch).toHaveBeenCalledWith({ month: LAST_COMPLETE_MONTH, from: null, to: null })
    const arg = rs.patch.mock.calls[0]![0] as { month: string }
    expect(arg.month).toMatch(/^\d{4}-\d{2}$/)
  })

  it('"This quarter" runs to the SETTLED edge, not to today, clearing ?month', async () => {
    const w = mount(DateRangeControl)
    await w.find('[data-testid="date-range-quarter"]').trigger('click')
    expect(rs.patch).toHaveBeenCalledTimes(1)
    expect(rs.patch).toHaveBeenCalledWith({ month: null, from: QUARTER_START, to: SETTLED })
    const arg = rs.patch.mock.calls[0]![0] as { to: string }
    expect(arg.to).not.toBe(TODAY)
  })

  it('BEFORE the clock lands, the date-bearing presets refuse rather than guess', async () => {
    clock = stubServerClock(null)
    const w = mount(DateRangeControl)
    await w.find('[data-testid="date-range-lastMonth"]').trigger('click')
    await w.find('[data-testid="date-range-quarter"]').trigger('click')
    expect(rs.patch).not.toHaveBeenCalled()
    expect(w.find('[data-testid="date-range-lastMonth"]').attributes('disabled')).toBeDefined()
  })

  it('the presets come alive when the clock lands, with the server\'s months', async () => {
    clock = stubServerClock(null)
    const w = mount(DateRangeControl)
    clock.value.value = { now: `${TODAY}T09:14:00Z`, today: TODAY, settledThrough: SETTLED }
    await w.vm.$nextTick()
    await w.find('[data-testid="date-range-lastMonth"]').trigger('click')
    expect(rs.patch).toHaveBeenCalledWith({ month: LAST_COMPLETE_MONTH, from: null, to: null })
  })

  it('an over-cap custom span shows an inline error and does not patch (L5)', async () => {
    const w = mount(DateRangeControl)
    await w.find('[data-testid="date-range-custom"]').trigger('click')
    await w.find('[data-testid="date-range-from"]').setValue('2000-01-01')
    await w.find('[data-testid="date-range-to"]').setValue('2100-01-01')
    expect(w.find('[data-testid="date-range-invalid"]').exists()).toBe(true)
    expect(w.find('[data-testid="date-range-invalid"]').text()).toMatch(/at most 400 days/)
    expect(rs.patch).not.toHaveBeenCalled()
  })

  it('a valid custom range applies from/to and clears ?month', async () => {
    const w = mount(DateRangeControl)
    await w.find('[data-testid="date-range-custom"]').trigger('click')
    await w.find('[data-testid="date-range-from"]').setValue('2026-06-01')
    await w.find('[data-testid="date-range-to"]').setValue('2026-06-15')
    expect(rs.patch).toHaveBeenCalledWith({ from: '2026-06-01', to: '2026-06-15', month: null })
  })

  it('a `?month=<current month>` deep-link reads as "This month" — no editor auto-open (#6)', () => {
    rs.month.value = CURRENT_MONTH
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-month"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="date-range-custom"]').attributes('aria-pressed')).toBe('false')
    expect(w.find('[data-testid="date-range-editor"]').exists()).toBe(false)
  })

  it('"This quarter" pill is active only when both ends match: a stored `to` before the settled day reads as Custom', () => {
    rs.from.value = QUARTER_START
    rs.to.value = '2000-06-15'
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-quarter"]').attributes('aria-pressed')).toBe('false')
    expect(w.find('[data-testid="date-range-custom"]').attributes('aria-pressed')).toBe('true')
  })

  it('"This quarter" pill is active when the stored range is the quarter to the settled day', () => {
    rs.from.value = QUARTER_START
    rs.to.value = SETTLED
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-quarter"]').attributes('aria-pressed')).toBe('true')
  })
})

describe('DateRangeControl held to bounds (an ended project, 22 Jun to 1 Aug)', () => {
  const bounds = { from: '2026-06-22', to: '2026-08-01' }
  const months = (w: ReturnType<typeof mount>) =>
    w.findAll('[data-testid="date-range-bounded-month"] option').map((o) => o.attributes('value')).filter(Boolean)

  it('offers only the months inside the bounds, and none of the open-ended presets', () => {
    const w = mount(DateRangeControl, { props: { bounds } })
    expect(months(w)).toEqual(['2026-06', '2026-07', '2026-08'])
    expect(w.find('[data-testid="date-range-lastMonth"]').exists()).toBe(false)
    expect(w.find('[data-testid="date-range-quarter"]').exists()).toBe(false)
  })

  it('a month wholly inside keeps the month key; one reaching past the end asks only for the days inside', async () => {
    const w = mount(DateRangeControl, { props: { bounds } })
    await w.find('[data-testid="date-range-bounded-month"]').setValue('2026-07')
    expect(rs.patch).toHaveBeenLastCalledWith({ month: '2026-07', from: null, to: null })
    await w.find('[data-testid="date-range-bounded-month"]').setValue('2026-08')
    expect(rs.patch).toHaveBeenLastCalledWith({ month: null, from: '2026-08-01', to: '2026-08-01' })
    await w.find('[data-testid="date-range-bounded-month"]').setValue('2026-06')
    expect(rs.patch).toHaveBeenLastCalledWith({ month: null, from: '2026-06-22', to: '2026-06-30' })
  })

  it('shows a clipped month as that month, not as a custom range', () => {
    rs.from.value = '2026-08-01'
    rs.to.value = '2026-08-01'
    const w = mount(DateRangeControl, { props: { bounds } })
    expect((w.find('[data-testid="date-range-bounded-month"]').element as HTMLSelectElement).value).toBe('2026-08')
    expect(w.find('[data-testid="date-range-editor"]').exists()).toBe(false)
  })

  it('a custom range starts on the bounds and refuses a day after the end', async () => {
    const w = mount(DateRangeControl, { props: { bounds } })
    await w.find('[data-testid="date-range-custom"]').trigger('click')
    expect((w.find('[data-testid="date-range-from"]').element as HTMLInputElement).value).toBe('2026-06-22')
    expect(w.find('[data-testid="date-range-to"]').attributes('max')).toBe('2026-08-01')
    await w.find('[data-testid="date-range-to"]').setValue('2026-08-20')
    await w.find('[data-testid="date-range-to"]').trigger('change')
    expect(w.find('[data-testid="date-range-invalid"]').text()).toContain('2026-08-01')
    expect(rs.patch).not.toHaveBeenCalled()
  })
})

describe('DateRangeControl on the financial calendar', () => {
  it('with the January default the labels read as the calendar quarter and the year starts 1 Jan', () => {
    stubServerClock('2026-12-08T09:14:00Z')
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-quarter"]').text()).toBe('This quarter Q4 2026 · Oct to Dec')
    expect(w.find('[data-testid="date-range-ytd"]').text()).toBe('Year to date from 1 Jan')
  })

  it('with a July start, the quarter and the year follow it', async () => {
    stubServerClock('2026-12-08T09:14:00Z', 7)
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-quarter"]').text()).toBe('This quarter Q2 FY27 · Oct to Dec')
    expect(w.find('[data-testid="date-range-ytd"]').text()).toBe('Year to date from 1 Jul')
    await w.find('[data-testid="date-range-ytd"]').trigger('click')
    expect(rs.patch).toHaveBeenCalledWith({ month: null, from: '2026-07-01', to: '2026-12-07' })
  })

  it('a July start in the first half of the calendar year starts the year the year before', async () => {
    stubServerClock('2027-03-15T09:14:00Z', 7)
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-quarter"]').text()).toContain('Q3 FY27 · Jan to Mar')
    await w.find('[data-testid="date-range-quarter"]').trigger('click')
    expect(rs.patch).toHaveBeenCalledWith({ month: null, from: '2027-01-01', to: '2027-03-14' })
  })

  it('"Year to date" is the active preset when the URL range starts on the year start', () => {
    stubServerClock('2026-12-08T09:14:00Z', 7)
    rs.from.value = '2026-07-01'
    rs.to.value = '2026-12-07'
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-ytd"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="date-range-quarter"]').attributes('aria-pressed')).toBe('false')
  })

  it('on the first day of the financial year "Year to date" is disabled and writes nothing', async () => {
    stubServerClock('2026-07-01T09:14:00Z', 7)
    const w = mount(DateRangeControl)
    const pill = w.find('[data-testid="date-range-ytd"]')
    expect(pill.attributes('disabled')).toBeDefined()
    expect(pill.attributes('title')).toContain('no completed day yet')
    await pill.trigger('click')
    expect(rs.patch).not.toHaveBeenCalled()
  })

  it('on 1 Jan with a July start the year is half done: Year to date is live, This quarter is not', () => {
    stubServerClock('2027-01-01T09:14:00Z', 7)
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-ytd"]').attributes('disabled')).toBeUndefined()
    expect(w.find('[data-testid="date-range-quarter"]').attributes('disabled')).toBeDefined()
  })
  it('a custom range starting on the year start but ending early is Custom, not Year to date', () => {
    stubServerClock('2026-12-08T09:14:00Z', 7)
    rs.from.value = '2026-07-01'
    rs.to.value = '2026-09-30'
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-ytd"]').attributes('aria-pressed')).toBe('false')
    expect(w.find('[data-testid="date-range-quarter"]').attributes('aria-pressed')).toBe('false')
    expect(w.find('[data-testid="date-range-custom"]').attributes('aria-pressed')).toBe('true')
  })

  it('in the first quarter, where the quarter and the year share a range, the pick wins and Year to date is the default', async () => {
    stubServerClock('2026-08-15T09:14:00Z', 7)
    const w = mount(DateRangeControl)
    await w.find('[data-testid="date-range-ytd"]').trigger('click')
    rs.from.value = '2026-07-01'
    rs.to.value = '2026-08-14'
    await w.vm.$nextTick()
    expect(w.find('[data-testid="date-range-ytd"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="date-range-quarter"]').attributes('aria-pressed')).toBe('false')
    await w.find('[data-testid="date-range-quarter"]').trigger('click')
    await w.vm.$nextTick()
    expect(w.find('[data-testid="date-range-quarter"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="date-range-ytd"]').attributes('aria-pressed')).toBe('false')
  })

  it('with nothing picked, a shared range reads as Year to date', () => {
    stubServerClock('2026-08-15T09:14:00Z', 7)
    rs.from.value = '2026-07-01'
    rs.to.value = '2026-08-14'
    const w = mount(DateRangeControl)
    expect(w.find('[data-testid="date-range-ytd"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="date-range-quarter"]').attributes('aria-pressed')).toBe('false')
  })
})
