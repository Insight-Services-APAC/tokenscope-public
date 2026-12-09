import { describe, it, expect } from 'vitest'
import { buildOutlookGeometry } from '../../../app/components/projects/outlook-geometry'
import type { OutlookChart } from '../../../shared/schemas/project-outlook'

const layout = { width: 600, height: 300, left: 40, right: 20, top: 20, bottom: 30 }
const change = (day: string, x: number, after: string, amount: string) => ({
  day, x, label: day, kind: 'top-up' as const, amount_usd: amount, budget_after_usd: after, via: 'direct' as const, asked_by: null, approved_by: 'Sam Lee',
})

describe('buildOutlookGeometry: the axis holds every budget level', () => {
  it('keeps a level that was raised and lowered again inside the plot', () => {
    const chart = {
      frame_kind: 'month',
      days_total: 30,
      actual: [{ x: 0, usd: 50, partial: false }],
      pace_end_usd: 1000,
      forecast: null,
      budget_usd: 1000,
      budget_start_usd: 1000,
      budget_changes: [change('2026-08-06', 5, '5000.00', '4000.00'), change('2026-08-09', 8, '1000.00', '-4000.00')],
      labels: { start: 'Aug 1', today: 'today', end: 'month end' },
      aria_label: '',
      table: [],
    } as unknown as OutlookChart
    const g = buildOutlookGeometry(chart, layout)
    expect(g.yMax).toBeGreaterThanOrEqual(5000)
    expect(g.budgetMarks[0]!.change.budget_after_usd).toBe('5000.00')
    for (const m of g.budgetMarks) {
      expect(m.y).toBeGreaterThanOrEqual(layout.top)
      expect(m.y).toBeLessThanOrEqual(layout.height - layout.bottom)
    }
    expect(g.budgetMarks[0]!.y).toBeLessThan(g.budgetMarks[1]!.y)
  })

  it('draws the replayed path with no steps and no current budget', () => {
    const chart = {
      frame_kind: 'month', days_total: 30, actual: [{ x: 0, usd: 50, partial: false }], pace_end_usd: null, forecast: null,
      budget_usd: null, budget_start_usd: 1000, labels: { start: 'Aug 1', today: 'today', end: 'month end' }, aria_label: '', table: [],
    } as unknown as OutlookChart
    const g = buildOutlookGeometry(chart, layout)
    expect(g.budgetPath).not.toBe('')
    expect(g.budgetEnd?.usd).toBe(1000)
    expect(g.budgetMarks).toEqual([])
  })
})
