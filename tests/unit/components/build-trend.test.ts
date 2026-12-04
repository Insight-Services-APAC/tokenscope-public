import { describe, it, expect } from 'vitest'
import { buildAcrossTrend } from '../../../app/components/reporting/across/build-trend'
import { buildRegionalTrend, type RegionalTrendRow } from '../../../app/components/reporting/regional/build-regional-trend'
import type { AcrossTrendPoint, Forecast } from '../../../shared/reports/types'

const JULY_FORECAST: Forecast = {
  asOfDate: '2026-07-03',
  daysElapsed: 3,
  daysInMonth: 31,
  factor: 31 / 3,
  meteredMtdUsd: 300,
  meteredProjectedUsd: 3100,
  projectedUsd: 3100,
}

function acrossPoints(): AcrossTrendPoint[] {
  const pts: AcrossTrendPoint[] = []
  for (let d = 1; d <= 30; d++) {
    pts.push({ day: `2026-06-${String(d).padStart(2, '0')}`, key: 'claude-code', value: 300 })
  }
  for (let d = 1; d <= 3; d++) {
    pts.push({ day: `2026-07-${String(d).padStart(2, '0')}`, key: 'claude-code', value: 100 })
  }
  return pts
}

describe('buildAcrossTrend — run-rate projection', () => {
  it('projects the CURRENT-MONTH MTD daily rate, not the whole-window total', () => {
    const { series, forecastFrom } = buildAcrossTrend(acrossPoints(), JULY_FORECAST, '2026-07')
    expect(forecastFrom).toBe('2026-07-04')
    const claude = series.find((s) => s.key === 'claude-code')!
    const firstProjected = claude.data.find((p) => p.x === '2026-07-04')!
    expect(firstProjected.y).toBeCloseTo(100, 5)
    expect(firstProjected.y).toBeLessThan(300)
    const projected = claude.data.filter((p) => p.x > '2026-07-03')
    expect(projected).toHaveLength(28)
    expect(projected.every((p) => Math.abs(p.y - 100) < 1e-6)).toBe(true)
  })

  it('emits actual points + dailyTotals for every day with data (no synthetic pre-fill)', () => {
    const { dailyTotals, series } = buildAcrossTrend(acrossPoints(), JULY_FORECAST, '2026-07')
    expect(dailyTotals).toHaveLength(33)
    expect(dailyTotals.slice(0, 30).every((v) => v === 300)).toBe(true)
    expect(dailyTotals.slice(30).every((v) => v === 100)).toBe(true)
    const claude = series.find((s) => s.key === 'claude-code')!
    expect(claude.data.find((p) => p.x === '2026-06-15')!.y).toBe(300)
  })

  it('no projected tail when the month is complete (asOf on the last day)', () => {
    const complete: Forecast = { ...JULY_FORECAST, asOfDate: '2026-07-31', daysElapsed: 31 }
    const { forecastFrom, series } = buildAcrossTrend(acrossPoints(), complete, '2026-07')
    expect(forecastFrom).toBeUndefined()
    expect(series[0]!.data.every((p) => p.y != null)).toBe(true)
  })

  it('no tail without a forecast or without a month key (custom-range mode)', () => {
    expect(buildAcrossTrend(acrossPoints(), null, '2026-07').forecastFrom).toBeUndefined()
    expect(buildAcrossTrend(acrossPoints(), JULY_FORECAST, null).forecastFrom).toBeUndefined()
  })

  it('projects zero/day when the current month has no MTD rows in the window', () => {
    const juneOnly = acrossPoints().filter((p) => p.day.startsWith('2026-06'))
    const { series } = buildAcrossTrend(juneOnly, JULY_FORECAST, '2026-07')
    const claude = series.find((s) => s.key === 'claude-code')!
    const firstProjected = claude.data.find((p) => p.x === '2026-07-04')!
    expect(firstProjected.y).toBe(0)
  })
})

describe('buildAcrossTrend — the three-lane §A ceiling (lane-visuals V1)', () => {
  it('surfaces NO copilot-agent / other series while they carry no spend (§A values byte-identical)', () => {
    const { series } = buildAcrossTrend(acrossPoints(), null, null)
    expect(series.map((s) => s.key)).toEqual(['claude-code', 'copilot-cli'])
  })

  it('surfaces the copilot-agent lane as its OWN series when it carries spend (never folded into other)', () => {
    const pts: AcrossTrendPoint[] = [
      ...acrossPoints(),
      { day: '2026-06-05', key: 'copilot-agent', value: 42 },
      { day: '2026-06-06', key: 'other', value: 7 },
    ]
    const { series } = buildAcrossTrend(pts, null, null)
    expect(series.map((s) => s.key)).toEqual(['claude-code', 'copilot-cli', 'copilot-agent', 'other'])
    const agent = series.find((s) => s.key === 'copilot-agent')!
    expect(agent.name).toBe('Copilot Coding Agent')
    expect(agent.data.find((p) => p.x === '2026-06-05')!.y).toBe(42)
    expect(series.find((s) => s.key === 'other')!.data.find((p) => p.x === '2026-06-06')!.y).toBe(7)
  })

  it('conservation: Σ per-day series values == dailyTotals across all four lanes', () => {
    const pts: AcrossTrendPoint[] = [
      ...acrossPoints(),
      { day: '2026-07-02', key: 'copilot-agent', value: 5 },
      { day: '2026-07-02', key: 'copilot-cli', value: 11 },
      { day: '2026-07-02', key: 'other', value: 2 },
    ]
    const { series, dailyTotals } = buildAcrossTrend(pts, null, null)
    const days = [...new Set(pts.map((p) => p.day))].sort()
    days.forEach((day, i) => {
      const sum = series.reduce((a, s) => a + (s.data.find((p) => p.x === day)?.y ?? 0), 0)
      expect(sum).toBeCloseTo(dailyTotals[i]!, 9)
    })
  })
})

describe('buildRegionalTrend — run-rate projection (registry keys, V2-Regional widening)', () => {
  const regionalPoints = (): RegionalTrendRow[] => [
    ...Array.from({ length: 30 }, (_, i): RegionalTrendRow => ({ day: `2026-06-${String(i + 1).padStart(2, '0')}`, key: 'claude-code', value: 300 })),
    ...Array.from({ length: 3 }, (_, i): RegionalTrendRow => ({ day: `2026-07-${String(i + 1).padStart(2, '0')}`, key: 'claude-code', value: 100 })),
  ]

  it('projects the current-month MTD rate on the claude-code lane', () => {
    const { series, forecastFrom } = buildRegionalTrend(regionalPoints(), JULY_FORECAST, '2026-07')
    expect(forecastFrom).toBe('2026-07-04')
    const claude = series.find((s) => s.key === 'claude-code')!
    expect(claude.name).toBe('Claude Code')
    expect(claude.data.find((p) => p.x === '2026-07-04')!.y).toBeCloseTo(100, 5)
  })

  it('three-lane §A ceiling: optional lanes surface ONLY when they carry spend', () => {
    expect(buildRegionalTrend(regionalPoints(), null, null).series.map((s) => s.key)).toEqual([
      'claude-code',
      'copilot-cli',
    ])
    const pts: RegionalTrendRow[] = [
      ...regionalPoints(),
      { day: '2026-06-05', key: 'copilot-agent', value: 42 },
      { day: '2026-06-06', key: 'other', value: 7 },
    ]
    const { series, dailyTotals } = buildRegionalTrend(pts, null, null)
    expect(series.map((s) => s.key)).toEqual(['claude-code', 'copilot-cli', 'copilot-agent', 'other'])
    expect(series.find((s) => s.key === 'copilot-agent')!.name).toBe('Copilot Coding Agent')
    const days = [...new Set(pts.map((p) => p.day))].sort()
    days.forEach((day, i) => {
      const sum = series.reduce((a, s) => a + (s.data.find((p) => p.x === day)?.y ?? 0), 0)
      expect(sum).toBeCloseTo(dailyTotals[i]!, 9)
    })
  })
})
