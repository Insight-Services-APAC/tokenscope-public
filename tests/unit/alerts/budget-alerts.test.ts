import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ALERT_KINDS, alertKind } from '../../../server/alerts/kinds'
import { BUDGET_ALERT_KINDS, budgetAlertMonth } from '../../../server/alerts/budget-alerts'
import { ASSIGNMENT_INBOX_CONDITIONS } from '../../../server/assignments/off'
import { PREVIEW_OFF_HANDLERS } from '../../../server/preview/off-handlers'
import { aiBudgetHref } from '../../../shared/alerts/budget-links'
import { INBOX_CATEGORY_INFO } from '../../../shared/inbox/categories'

const MIGRATION = readFileSync(resolve(__dirname, '../../../drizzle/migrations/0210_budget_alert_audiences.sql'), 'utf8')

describe('AI budget alert kinds', () => {
  it('are inbox conditions behind the ai-budget switch, one episode per month', () => {
    for (const name of BUDGET_ALERT_KINDS) {
      const k = alertKind(name)
      expect(k.output, name).toBe('inbox')
      expect(k.type, name).toBe('condition')
      expect(k.preview, name).toBe('ai-budget')
      expect('period' in k && k.period, name).toBe('month')
      expect(k.emailAtOnce, name).toBe(false)
    }
  })

  it('go only to finance readers or the unit owner, and the SQL implements both audiences', () => {
    for (const name of BUDGET_ALERT_KINDS) expect(['finance-readers', 'unit-owner']).toContain(alertKind(name).audience)
    expect(alertKind('ai-budget-unit-over').audience).toBe('finance-readers')
    expect(alertKind('ai-budget-unit-over-owner').audience).toBe('unit-owner')
    expect(MIGRATION).toContain("p_audience = 'finance-readers'")
    expect(MIGRATION).toContain("p_audience = 'unit-owner'")
  })

  it('say Business Unit, never cost centre, and have an inbox label', () => {
    for (const name of BUDGET_ALERT_KINDS) {
      const k = alertKind(name)
      expect(`${k.label} ${k.dealtWith} ${'titleMany' in k ? k.titleMany : ''}`.toLowerCase()).not.toContain('cost centre')
      expect(Object.keys(INBOX_CATEGORY_INFO)).toContain(name)
    }
  })

  it('every ai-budget inbox condition we declare is listed for the switch-off close', () => {
    for (const name of BUDGET_ALERT_KINDS) expect(ASSIGNMENT_INBOX_CONDITIONS).toContain(name)
    expect(PREVIEW_OFF_HANDLERS['ai-budget'].length).toBeGreaterThan(0)
    const declared = ALERT_KINDS.filter((k) => k.kind.startsWith('ai-budget-')).map((k) => k.kind)
    expect([...declared].sort()).toEqual([...BUDGET_ALERT_KINDS].sort())
  })

  it('links point at the AI budget tab of Reporting', () => {
    expect(aiBudgetHref('overview')).toBe('/reporting?scope=ai-budget&view=overview')
    expect(aiBudgetHref('by-tool', { tool: 'github' })).toBe('/reporting?scope=ai-budget&view=by-tool&tool=github')
    expect(aiBudgetHref('by-unit', { unit: '9a1e0000-0000-4000-8000-000000000001' })).toContain('unit=9a1e0000')
  })

  it('names the period by the UTC month of the clock it is given', () => {
    expect(budgetAlertMonth(new Date('2026-11-30T23:59:59Z'))).toBe('2026-11')
    expect(budgetAlertMonth(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12')
  })
})
