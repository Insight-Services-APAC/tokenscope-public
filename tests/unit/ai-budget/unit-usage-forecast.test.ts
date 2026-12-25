import { describe, it, expect } from 'vitest'
import { buildUsageMonth, usageReadFrom, type UsageDay } from '../../../server/ai-budget/unit-usage-forecast'

const clock = (today: string, settledThrough: string) => ({ now: `${today}T10:00:00.000Z`, today, settledThrough }) as never

// why(invariant): the helper writes one row per day from the first to the last day given, inclusive.
function flat(tool: UsageDay['tool'], from: string, to: string, usd = 10): UsageDay[] {
  const out: UsageDay[] = []
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d = new Date(d.getTime() + 86_400_000)) out.push({ day: d.toISOString().slice(0, 10), tool, usd })
  return out
}

describe('buildUsageMonth', () => {
  it('counts only days up to the settled day; the still-filling day is partial and never in the spend', () => {
    const rows = [...flat('anthropic', '2026-10-01', '2026-11-19'), { day: '2026-11-20', tool: 'anthropic' as const, usd: 999 }]
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows, budgetUsd: null })
    expect(m.spentUsd).toBe(190)
    expect(m.byTool).toEqual([{ tool: 'anthropic', label: 'Claude', usd: 190, estimated: false }])
    const today = m.days.find((d) => d.day === '2026-11-20')!
    expect(today).toMatchObject({ cumulativeActualUsd: null, partial: true })
    expect(m.days.find((d) => d.day === '2026-11-19')!.cumulativeActualUsd).toBe(190)
    expect(m.settledThrough).toBe('2026-11-19')
  })

  it('forecasts settled spend plus the mean of the last 14 settled days times the days left, per tool', () => {
    const rows = [...flat('anthropic', '2026-10-01', '2026-11-19', 10), ...flat('github', '2026-10-01', '2026-11-19', 4)]
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows, budgetUsd: null })
    expect(m.forecastUsd).toBe(300 + 120)
    expect(m.byTool.reduce((a, t) => a + t.usd, 0)).toBeCloseTo(m.spentUsd, 2)
    expect(m.incomplete).toEqual([])
  })

  it('a tool that began 10 days ago still forecasts: the days before its first usage are settled zeros', () => {
    const rows = [...flat('anthropic', '2026-10-01', '2026-11-19'), ...flat('github', '2026-11-10', '2026-11-19')]
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows, budgetUsd: 1000 })
    expect(m.forecastUsd).toBeCloseTo(300 + 100 + (100 / 14) * 11, 2)
    expect(m.incomplete).toEqual([])
  })

  it('splits tools as the burn panel does: Claude, Copilot, Microsoft, and the rest as other, adding up to the total', () => {
    const rows = [
      ...flat('anthropic', '2026-11-01', '2026-11-19', 3),
      ...flat('github', '2026-11-01', '2026-11-19', 2),
      ...flat('other', '2026-11-01', '2026-11-19', 1),
    ]
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows, budgetUsd: null })
    expect(m.byTool.map((t) => [t.tool, t.label, t.usd])).toEqual([
      ['anthropic', 'Claude', 57],
      ['github', 'GitHub Copilot', 38],
      ['other', 'Other', 19],
    ])
    expect(m.byTool.reduce((a, t) => a + t.usd, 0)).toBeCloseTo(m.spentUsd, 2)
  })

  const unpriced = (day: string): UsageDay => ({ day, tool: 'microsoft', usd: 0, unpricedCredits: 100 })
  const note = (month: string) => `dollars incomplete: no credit price for ${month}`

  it('unpriced credits in this month: the spend is a lower bound, no forecast, no pass day, the note is the first reason', () => {
    const rows = [...flat('anthropic', '2026-10-01', '2026-11-19', 10), unpriced('2026-11-03')]
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows, budgetUsd: 100 })
    expect(m.spentUsd).toBe(190)
    expect(m.m365Incomplete).toBe(note('2026-11'))
    expect(m.forecastUsd).toBeNull()
    expect(m.passesBudgetOn).toBeNull()
    expect(m.incomplete).toEqual([note('2026-11')])
    expect(m.days.every((d) => d.cumulativeForecastUsd === null)).toBe(true)
  })

  it('unpriced credits only in the 14 days the forecast reads, in last month: the spend stands, the forecast is withheld with the reason', () => {
    const m = buildUsageMonth({ clock: clock('2026-11-10', '2026-11-09'), rows: [...flat('anthropic', '2026-10-01', '2026-11-09'), unpriced('2026-10-30')], budgetUsd: null })
    expect(m.m365Incomplete).toBeNull()
    expect(m.spentUsd).toBe(90)
    expect(m.forecastUsd).toBeNull()
    expect(m.incomplete).toEqual([note('2026-10')])
  })

  it('the read starts at the earlier of last month and the first forecast day', () => {
    expect(usageReadFrom(clock('2026-11-20', '2026-11-19'))).toBe('2026-10-01')
    expect(usageReadFrom(clock('2026-11-02', '2026-11-01'))).toBe('2026-10-01')
    expect(usageReadFrom(clock('2026-11-20', '2026-10-05'))).toBe('2026-09-22')
  })
  it('unpriced credits in forecast days before last month are seen once the read reaches them, and do not mark last month a lower bound', () => {
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-10-05'), rows: [...flat('anthropic', '2026-09-22', '2026-10-05'), unpriced('2026-09-25')], budgetUsd: null })
    expect(m.forecastUsd).toBeNull()
    expect(m.incomplete[0]).toContain('2026-09')
    expect(m.lastMonthLowerBound).toBe(false)
  })
  it('last month stopping at an early settled day says where it stops', () => {
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-10-12'), rows: flat('anthropic', '2026-10-01', '2026-10-12'), budgetUsd: null })
    expect(m.lastMonthThrough).toBe('2026-10-12')
    expect(buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows: flat('anthropic', '2026-10-01', '2026-11-19'), budgetUsd: null }).lastMonthThrough).toBeNull()
  })
  it('unpriced credits only in last month before the forecast window: this month and its forecast are complete, the grey line says so', () => {
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows: [...flat('anthropic', '2026-10-01', '2026-11-19'), unpriced('2026-10-05')], budgetUsd: null })
    expect(m.m365Incomplete).toBeNull()
    expect(m.forecastUsd).toBe(300)
    expect(m.incomplete).toEqual([])
    expect(m.notes).toEqual([`The grey last-month line is a lower bound (${note('2026-10')}).`])
  })

  it('keeps Microsoft 365 Copilot as its own estimated tool and counts it in the total', () => {
    const rows = [...flat('anthropic', '2026-10-01', '2026-11-19'), ...flat('microsoft', '2026-10-01', '2026-11-19', 2)]
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows, budgetUsd: null })
    expect(m.byTool.map((t) => [t.tool, t.estimated])).toEqual([
      ['anthropic', false],
      ['microsoft', true],
    ])
    expect(m.spentUsd).toBe(190 + 38)
  })

  it('names the first day the path is over the budget', () => {
    const rows = flat('anthropic', '2026-10-01', '2026-11-19', 10)
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows, budgetUsd: 100 })
    expect(m.passesBudgetOn).toBe('2026-11-11')
  })

  it('on the first day of a month nothing is settled in it: spend is zero, last month stops at the settled day', () => {
    const rows = flat('anthropic', '2026-10-01', '2026-10-31')
    const m = buildUsageMonth({ clock: clock('2026-11-01', '2026-10-31'), rows, budgetUsd: null })
    expect(m.spentUsd).toBe(0)
    expect(m.settledThrough).toBeNull()
    expect(m.byTool).toEqual([])
    expect(m.days.every((d) => d.cumulativeActualUsd === null)).toBe(true)
    expect(m.lastMonthCumulative.at(-1)).toEqual({ dayOfMonth: 31, cumulativeUsd: 310 })
  })

  it('with no usage at all there is no forecast and no reason', () => {
    const m = buildUsageMonth({ clock: clock('2026-11-20', '2026-11-19'), rows: [], budgetUsd: null })
    expect(m).toMatchObject({ spentUsd: 0, forecastUsd: null, incomplete: [], byTool: [] })
  })
})

describe('buildUsageMonth with Codex usage that has no price', () => {
  const gap = (day: string): UsageDay => ({ day, tool: 'other', usd: 0, unpriced: 500 })
  const at = clock('2026-11-20', '2026-11-19')

  it('has no forecast or pass day, rounds the spend down and names the month', () => {
    const m = buildUsageMonth({ clock: at, rows: [...flat('anthropic', '2026-10-01', '2026-11-19', 10.0005), gap('2026-11-03')], budgetUsd: 100 })
    expect(m).toMatchObject({ forecastUsd: null, passesBudgetOn: null, spentUsd: 190 })
    expect(m.m365Incomplete).toBe('dollars incomplete: no price for some OpenAI Codex usage in 2026-11')
  })

  it('rounds down only the tool that has the gap', () => {
    const rows: UsageDay[] = [{ day: '2026-11-02', tool: 'anthropic', usd: 10.006 }, { day: '2026-11-02', tool: 'other', usd: 5.006 }, gap('2026-11-03')]
    expect(buildUsageMonth({ clock: at, rows, budgetUsd: 100 }).byTool.map((t) => [t.tool, t.usd])).toEqual([['anthropic', 10.01], ['other', 5]])
  })

  it('with nothing priced still says why, and forecasts nothing', () => {
    const m = buildUsageMonth({ clock: at, rows: [gap('2026-11-03')], budgetUsd: 100 })
    expect(m).toMatchObject({ forecastUsd: null, spentUsd: 0 })
    expect(m.incomplete).toEqual(['dollars incomplete: no price for some OpenAI Codex usage in 2026-11'])
  })
})
