// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { resolveSelection, viewsFor, noForecastText, noBillCell } from '../../../app/components/ai-budget/view-state'
import { buildStacked, dayOfYear, daysInYear } from '../../../app/components/ai-budget/chart-geometry'
import { aiBudgetScopeGrant, effectiveReportGrants } from '../../../shared/auth/report-visibility'
import { aiBudgetHref } from '../../../shared/alerts/budget-links'

const UNIT = '9a1e0000-0000-4000-8000-000000000001'

describe('the alert deep links land on the right view, tool and unit', () => {
  const query = (href: string) => Object.fromEntries(new URL(href, 'https://x.test').searchParams)

  it('overview and by-tool carry the tool, by-unit carries the unit', () => {
    expect(resolveSelection(query(aiBudgetHref('overview')), 'all')).toMatchObject({ view: 'overview', tool: null, unit: null })
    expect(resolveSelection(query(aiBudgetHref('by-tool', { tool: 'github' })), 'all')).toMatchObject({ view: 'by-tool', tool: 'github' })
    expect(resolveSelection(query(aiBudgetHref('overview', { tool: 'microsoft' })), 'all')).toMatchObject({ view: 'overview', tool: 'microsoft' })
    expect(resolveSelection(query(aiBudgetHref('by-unit', { unit: UNIT })), 'all')).toMatchObject({ view: 'by-unit', unit: UNIT, tool: null })
  })

  it('ignores a tool or unit that is not one', () => {
    expect(resolveSelection({ view: 'by-tool', tool: 'bogus' }, 'all').tool).toBeNull()
    expect(resolveSelection({ view: 'by-unit', unit: 'not-a-uuid' }, 'all').unit).toBeNull()
    expect(resolveSelection({ view: 'nonsense' }, 'all').view).toBe('overview')
    expect(resolveSelection({}, 'all').period).toBe('month')
    expect(resolveSelection({ view: 'by-unit', period: 'year' }, 'all').period).toBe('year')
  })

  it('a Business Unit owner is clamped to By Business Unit whatever the address says', () => {
    expect(viewsFor('owner')).toEqual(['by-unit'])
    for (const view of ['overview', 'by-tool', undefined]) {
      expect(resolveSelection({ view, tool: 'github' }, 'owner')).toMatchObject({ view: 'by-unit', tool: null })
    }
    expect(resolveSelection({ view: 'by-unit', unit: UNIT }, 'owner').unit).toBe(UNIT)
    expect(viewsFor('all')).toEqual(['overview', 'by-tool', 'by-unit'])
  })

  it('names the reason a tool has no forecast', () => {
    expect(noForecastText('fewer-than-14-settled-days', 9)).toBe('No forecast yet: needs 14 settled days (9 so far).')
    expect(noForecastText('year-not-started', 0)).toBe('No forecast: this year has not started.')
    expect(noForecastText('no-settled-days-in-window', 0)).toContain('no settled days')
    expect(noForecastText('no-bill', 0)).toBe('No forecast yet: no bill received for this year.')
  })

  it('says there is nothing to bill, not that a bill is awaited, when no organisation is chargeable', () => {
    const note = 'No chargeable Copilot organisation is connected, so there is no billed Copilot amount.'
    expect(noForecastText('no-bill', 0, note)).toBe(`No forecast. ${note}`)
    expect(noForecastText('no-bill', 0, null)).toBe('No forecast yet: no bill received for this year.')
    expect(noForecastText('fewer-than-14-settled-days', 9, note)).toBe('No forecast yet: needs 14 settled days (9 so far).')
    expect(noBillCell(note)).toBe('Not billed')
    expect(noBillCell(null)).toBe('No bill yet')
  })
})

describe('who gets the AI budget tab', () => {
  const grantsOf = (role: 'platform-admin' | 'admin' | 'developer' | 'manager', owns: boolean, finance = false) =>
    effectiveReportGrants({ role, ownsCostCentre: owns, permissions: finance ? ['finance'] : [] })
  const grant = (g: ReturnType<typeof grantsOf>, o: { on?: boolean; owns?: boolean; admin?: boolean }) =>
    aiBudgetScopeGrant(g, { switchOn: o.on ?? true, ownsUnit: o.owns ?? false, platformAdmin: o.admin ?? false })

  it('is hidden for everyone while the switch is off', () => {
    expect(grant(grantsOf('platform-admin', false), { on: false, admin: true })).toEqual({ tab: false, audience: null, canSetBudgets: false })
    expect(grant(grantsOf('developer', true), { on: false, owns: true }).tab).toBe(false)
  })

  it('shows the company to admins and finance grant holders; only admins set company budgets', () => {
    expect(grant(grantsOf('platform-admin', false), { admin: true })).toEqual({ tab: true, audience: 'all', canSetBudgets: true })
    expect(grant(grantsOf('developer', false, true), {})).toEqual({ tab: true, audience: 'all', canSetBudgets: false })
  })

  it('clamps a Business Unit owner to their unit and lets them set it', () => {
    expect(grant(grantsOf('developer', true), { owns: true })).toEqual({ tab: true, audience: 'owner', canSetBudgets: true })
  })

  it('gives a region admin and a manager nothing', () => {
    expect(grant(grantsOf('admin', false), {}).tab).toBe(false)
    expect(grant(grantsOf('manager', false), {}).tab).toBe(false)
  })
})

describe('the chart geometry', () => {
  it('counts days of the year with the leap rule', () => {
    expect(daysInYear(2026)).toBe(365)
    expect(daysInYear(2028)).toBe(366)
    expect(dayOfYear('2026-03-01')).toBe(60)
    expect(dayOfYear('2028-03-01')).toBe(61)
    expect(dayOfYear('2026-12-31')).toBe(365)
  })

  const layout = { width: 760, height: 330, left: 52, right: 56, top: 18, bottom: 28 }
  const days = [
    { day: '2026-10-26', settled: true, anthropic: 100, github: 50, microsoft: null, budget_line_usd: 200 },
    { day: '2026-10-27', settled: false, anthropic: 110, github: 55, microsoft: null, budget_line_usd: 210 },
  ]

  it('draws unsettled days as a separate partial area, never as a dip, and the forecast dashed from the last settled day', () => {
    const c = buildStacked({
      year: 2026,
      days,
      forecast: [{ tool: 'anthropic', from_day: '2026-10-26', points: [{ day: '2026-10-28', cumulative_usd: 130 }] }],
      budgetYearUsd: 480,
      today: '2026-10-28',
      layout,
    })
    expect(c.hasPartial).toBe(true)
    expect(c.partialAreas.anthropic).not.toBe('')
    expect(c.settledAreas.anthropic).not.toBe('')
    expect(c.forecastLines.anthropic.startsWith('M')).toBe(true)
    expect(c.forecastLines.github).toBe('')
    expect(c.todayX).not.toBeNull()
    expect(c.yMax).toBeGreaterThanOrEqual(480)
    expect(c.budgetFuture).not.toBe('')
  })

  it('stacks OpenAI only once its bill is read', () => {
    const args = { year: 2026, days: days.map((d) => ({ ...d, openai: 400 })), forecast: [], budgetYearUsd: null, today: '2026-10-28', layout }
    expect(buildStacked({ ...args, openaiBilled: true }).yMax).toBeGreaterThanOrEqual(565)
    expect(buildStacked(args).yMax).toBeLessThan(400)
  })

  it('has no partial area when every day is settled', () => {
    const c = buildStacked({ year: 2026, days: days.map((d) => ({ ...d, settled: true })), forecast: [], budgetYearUsd: null, today: '2026-10-28', layout })
    expect(c.hasPartial).toBe(false)
    expect(c.partialAreas.anthropic).toBe('')
    expect(c.budgetFuture).toBe('')
  })
})
