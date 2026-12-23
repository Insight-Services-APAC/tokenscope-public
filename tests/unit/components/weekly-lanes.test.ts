// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  buildWeeklyLanes,
  computeCompositionDelta,
  computePeakDay,
  groupLaneDaysToWeeks,
  mondayOf,
  type WeeklyLaneCell,
} from '../../../app/components/reporting/charts/weekly-lanes'
import { buildChargebackLaneTrendWeekly } from '../../../app/components/reporting/build-chargeback-trend'
import { FOLDED_LANE_ID, MAX_CHART_LANES } from '../../../app/components/reporting/charts/fold-lanes'

const cents = (n: number) => Math.round(n * 100)

const FROM = '2026-05-04'
const TO = '2026-07-12'
const TODAY = '2026-07-08'
const WEEKS = [
  '2026-05-04', '2026-05-11', '2026-05-18', '2026-05-25', '2026-06-01',
  '2026-06-08', '2026-06-15', '2026-06-22', '2026-06-29', '2026-07-06',
]
const COMPLETE = WEEKS.slice(0, 9)

function makeCells(): WeeklyLaneCell[] {
  const cells: WeeklyLaneCell[] = []
  for (const w of COMPLETE) {
    cells.push({ weekStart: w, lane: 'claude', usd: 100.01 })
    cells.push({ weekStart: w, lane: 'claude-ai', usd: 50.03 })
    cells.push({ weekStart: w, lane: 'claude-cowork', usd: 25.07 })
    cells.push({ weekStart: w, lane: 'claude-office', usd: 10.11 })
    cells.push({ weekStart: w, lane: 'claude-design', usd: 2.01 })
    cells.push({ weekStart: w, lane: 'claude-slack', usd: 1.02 })
  }
  cells.push({ weekStart: '2026-07-06', lane: 'claude', usd: 30.55 })
  cells.push({ weekStart: '2026-07-06', lane: 'claude-design', usd: 500 })
  return cells
}

describe('buildWeeklyLanes — fold + partial-week rules (I1)', () => {
  it('zero-fills the ISO-week axis and flags the partial current week', () => {
    const b = buildWeeklyLanes(makeCells(), { from: FROM, to: TO, today: TODAY })
    expect(b.weeks).toEqual(WEEKS)
    expect(b.inProgressWeek).toBe('2026-07-06')
  })

  it('CONSERVATION: Σ(rendered series, incl. partial week) == Σ(input cells), cent-exact', () => {
    const cells = makeCells()
    const b = buildWeeklyLanes(cells, { from: FROM, to: TO, today: TODAY })
    const rendered = b.series.reduce((a, s) => a + s.data.reduce((x, p) => x + (p.y ?? 0), 0), 0)
    const input = cells.reduce((a, c) => a + c.usd, 0)
    expect(cents(rendered)).toBe(cents(input))
    expect(cents(b.totalUsd)).toBe(cents(input))
    for (const [wi, w] of b.weeks.entries()) {
      const seriesSum = b.series.reduce((a, s) => a + (s.data[wi]?.y ?? 0), 0)
      const cellSum = cells.filter((c) => c.weekStart === w).reduce((a, c) => a + c.usd, 0)
      expect(cents(seriesSum)).toBe(cents(cellSum))
    }
  })

  it('folds to ≤ MAX_CHART_LANES series; membership ranks on COMPLETE weeks only (r1-F4)', () => {
    const b = buildWeeklyLanes(makeCells(), { from: FROM, to: TO, today: TODAY })
    expect(b.series.length).toBeLessThanOrEqual(MAX_CHART_LANES)
    expect(b.laneIds).toEqual(['claude', 'claude-ai', 'claude-cowork', 'claude-office', FOLDED_LANE_ID])
    expect(b.folded.map((f) => f.lane).sort()).toEqual(['claude-design', 'claude-slack'])
    const design = b.folded.find((f) => f.lane === 'claude-design')!
    expect(cents(design.total)).toBe(cents(2.01 * 9 + 500))
  })

  it('renders the partial week INSIDE the bars (the remainder carries its $500)', () => {
    const b = buildWeeklyLanes(makeCells(), { from: FROM, to: TO, today: TODAY })
    const remainder = b.series.find((s) => s.key === FOLDED_LANE_ID)!
    const partialIdx = b.weeks.indexOf('2026-07-06')
    expect(cents(remainder.data[partialIdx]!.y)).toBe(cents(500))
    expect(b.remainderByWeek['2026-07-06']).toEqual([
      { lane: 'claude-design', label: 'Claude Design', usd: 500 },
    ])
    expect(b.remainderByWeek['2026-05-04']).toEqual([
      { lane: 'claude-design', label: 'Claude Design', usd: 2.01 },
      { lane: 'claude-slack', label: 'Claude in Slack', usd: 1.02 },
    ])
  })

  it('share band: each data week sums to EXACTLY 100.00 (allocate-cents, not naive rounding)', () => {
    const b = buildWeeklyLanes(makeCells(), { from: FROM, to: TO, today: TODAY })
    for (const [wi, w] of b.weeks.entries()) {
      const shares = b.shareSeries.map((s) => s.data[wi]!.y ?? 0)
      const weekHasData = b.series.some((s) => (s.data[wi]?.y ?? 0) !== 0)
      const sum = shares.reduce((a, v) => a + v, 0)
      if (weekHasData) {
        expect(Math.round(sum * 100), `week ${w}`).toBe(100_00)
      } else {
        expect(sum).toBe(0)
      }
      for (const v of shares) expect(cents(v)).toBe(cents(Number(v.toFixed(2))))
    }
  })

  it('no fold when the lane count fits; empty input renders an empty (but axed) window', () => {
    const cells: WeeklyLaneCell[] = [
      { weekStart: '2026-05-04', lane: 'claude', usd: 3.33 },
      { weekStart: '2026-05-11', lane: 'claude-ai', usd: 1.11 },
    ]
    const b = buildWeeklyLanes(cells, { from: FROM, to: TO, today: TODAY })
    expect(b.laneIds).toEqual(['claude', 'claude-ai'])
    expect(b.folded).toEqual([])
    const empty = buildWeeklyLanes([], { from: FROM, to: TO, today: TODAY })
    expect(empty.weeks).toEqual(WEEKS)
    expect(empty.series).toEqual([])
    expect(empty.totalUsd).toBe(0)
  })
})

describe('buildWeeklyLanes — the axis stops at the present', () => {
  const FAR = '2026-09-13'

  it('does not emit weeks that have not begun', () => {
    const b = buildWeeklyLanes(makeCells(), { from: FROM, to: FAR, today: TODAY })
    expect(b.weeks.at(-1)).toBe('2026-07-06')
    expect(b.weeks).toEqual(WEEKS)
    for (const s of b.series) {
      expect(s.data.every((p) => p.x <= '2026-07-06'), `${s.key} has no future points`).toBe(true)
    }
  })

  it('still extends past today when a CELL genuinely carries a later week', () => {
    const cells = [...makeCells(), { weekStart: '2026-07-20', lane: 'claude', usd: 77 }]
    const b = buildWeeklyLanes(cells, { from: FROM, to: FAR, today: TODAY })
    expect(b.weeks.at(-1)).toBe('2026-07-20')
    const claude = b.series.find((s) => s.key === 'claude')!
    expect(claude.data.find((p) => p.x === '2026-07-20')?.y).toBe(77)
  })

  it('leaves a window that already ends at today completely unchanged', () => {
    const clamped = buildWeeklyLanes(makeCells(), { from: FROM, to: TO, today: TODAY })
    expect(clamped.weeks).toEqual(WEEKS)
    expect(clamped.inProgressWeek).toBe('2026-07-06')
  })

  it('keeps an EMPTY PAST week as a genuine zero', () => {
    const cells = makeCells().filter((c) => c.weekStart !== '2026-06-01')
    const b = buildWeeklyLanes(cells, { from: FROM, to: FAR, today: TODAY })
    expect(b.weeks).toContain('2026-06-01')
    const claude = b.series.find((s) => s.key === 'claude')!
    expect(claude.data.find((p) => p.x === '2026-06-01')?.y).toBe(0)
  })
})

describe('computeCompositionDelta — UNFOLDED basis, complete-4 vs prior-4 (r1-F5)', () => {
  it('recomputes the delta independently from the raw rows', () => {
    const cells = makeCells()
    const b = buildWeeklyLanes(cells, { from: FROM, to: TO, today: TODAY })
    const last4 = new Set(COMPLETE.slice(-4))
    const prior4 = new Set(COMPLETE.slice(-8, -4))
    const sum = (weeks: Set<string>, pred: (c: WeeklyLaneCell) => boolean) =>
      cells.filter((c) => weeks.has(c.weekStart) && pred(c)).reduce((a, c) => a + c.usd, 0)
    const last4NonCode = sum(last4, (c) => c.lane !== 'claude')
    const prior4NonCode = sum(prior4, (c) => c.lane !== 'claude')
    const last4Total = sum(last4, () => true)
    const prior4Total = sum(prior4, () => true)

    const d = b.delta!
    expect(d.nonCodeAvgWeekUsd).toBeCloseTo(last4NonCode / 4, 10)
    expect(d.nonCodeMomPct).toBeCloseTo((last4NonCode - prior4NonCode) / prior4NonCode, 10)
    expect(d.nonCodeSharePct).toBeCloseTo(last4NonCode / last4Total, 10)
    expect(d.nonCodeShareDeltaPts).toBeCloseTo(
      last4NonCode / last4Total - prior4NonCode / prior4Total,
      10,
    )
  })

  it('the PARTIAL week never enters the delta (r1-F4)', () => {
    const base = makeCells().filter((c) => c.weekStart !== '2026-07-06')
    const withPartial = [
      ...base,
      { weekStart: '2026-07-06', lane: 'claude-ai', usd: 9_999.99 },
    ]
    const a = buildWeeklyLanes(base, { from: FROM, to: TO, today: TODAY }).delta
    const b = buildWeeklyLanes(withPartial, { from: FROM, to: TO, today: TODAY }).delta
    expect(b).toEqual(a)
  })

  it('withholds the delta below 8 complete weeks (no honest MoM exists)', () => {
    const cells = COMPLETE.slice(0, 5).map((w) => ({ weekStart: w, lane: 'claude', usd: 10 }))
    expect(
      computeCompositionDelta(cells, COMPLETE.slice(0, 5)),
    ).toBeNull()
    const short = buildWeeklyLanes(cells, { from: '2026-06-08', to: TO, today: TODAY })
    expect(short.delta).toBeNull()
  })
})

describe('weekly regrouping — the I4 grain-conservation test', () => {
  it('mondayOf matches Postgres date_trunc(week) Mondays', () => {
    expect(mondayOf('2026-07-01')).toBe('2026-06-29')
    expect(mondayOf('2026-07-06')).toBe('2026-07-06')
    expect(mondayOf('2026-07-12')).toBe('2026-07-06')
  })

  it('weekly Σ == daily Σ for the same window, cent-exact (buildChargebackLaneTrendWeekly)', () => {
    const daily = [
      { day: '2026-07-01', lane: 'claude', chargeUsd: 12.34 },
      { day: '2026-07-02', lane: 'claude', chargeUsd: 1.11 },
      { day: '2026-07-02', lane: 'claude-ai', chargeUsd: 5.55 },
      { day: '2026-07-07', lane: 'claude', chargeUsd: 7.89 },
    ]
    const totalSeries = ['2026-07-01', '2026-07-02', '2026-07-03', '2026-07-04', '2026-07-05', '2026-07-06', '2026-07-07']
      .map((day) => ({
        day,
        chargeUsd: daily.filter((p) => p.day === day).reduce((a, p) => a + p.chargeUsd, 0),
      }))
    const weekly = buildChargebackLaneTrendWeekly(daily, totalSeries, TODAY)
    const weeklySum = weekly.series.reduce((a, s) => a + s.data.reduce((x, p) => x + (p.y ?? 0), 0), 0)
    const dailySum = daily.reduce((a, p) => a + p.chargeUsd, 0)
    expect(cents(weeklySum)).toBe(cents(dailySum))
    const cellsByWeek = groupLaneDaysToWeeks(daily)
    expect(new Set(cellsByWeek.map((c) => c.weekStart))).toEqual(new Set(['2026-06-29', '2026-07-06']))
    expect(weekly.weeks).toEqual(['2026-06-29', '2026-07-06'])
    expect(weekly.inProgressWeek).toBe('2026-07-06')
  })
})

describe('computePeakDay — the chip binds to the chart’s OWN day series (r2-3)', () => {
  const series = [
    {
      data: [
        { x: '2026-07-01', y: 10 },
        { x: '2026-07-02', y: 90.5 },
        { x: '2026-07-03', y: 40 },
      ],
    },
    {
      data: [
        { x: '2026-07-01', y: 5 },
        { x: '2026-07-02', y: 9.5 },
        { x: '2026-07-03', y: 60 },
      ],
    },
  ]

  it('returns the max SUMMED day across the same series the chart stacks', () => {
    expect(computePeakDay(series)).toEqual({ day: '2026-07-02', totalUsd: 100 })
  })

  it('excludes projected days (a run-rate guess never wins the chip)', () => {
    const withTail = [
      { data: [...series[0]!.data, { x: '2026-07-04', y: 500 }] },
      series[1]!,
    ]
    expect(computePeakDay(withTail, { excludeFrom: '2026-07-04' })).toEqual({
      day: '2026-07-02',
      totalUsd: 100,
    })
  })

  it('null when nothing positive renders', () => {
    expect(computePeakDay([{ data: [{ x: '2026-07-01', y: 0 }] }])).toBeNull()
    expect(computePeakDay([])).toBeNull()
  })
})
