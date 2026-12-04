import { describe, it, expect } from 'vitest'
import { summaryToCsv } from '../../../server/ai-budget/csv'
import type { AiBudgetSummary } from '../../../shared/ai-budget/types'

const summary = (noBill: boolean): AiBudgetSummary =>
  ({
    year: 2026,
    clock: { settled_through: '2026-11-19' },
    consumption_note: 'note',
    settle_rule: 'rule',
    forecast: { excluded: [] },
    tools: [
      { tool: 'anthropic', label: 'Claude', no_bill: false },
      { tool: 'github', label: 'GitHub Copilot', no_bill: noBill },
    ],
    months: [
      { month: '2026-01', state: 'billed', budget_usd: 100, anthropic_usd: 10, github_usd: null, microsoft_usd: null, spent_usd: 10, forecast_usd: 10 },
    ],
  }) as unknown as AiBudgetSummary

describe('summaryToCsv: spent_usd says what it leaves out (issue 849)', () => {
  it('names a tool with no bill in a comment line above the header, so the column set is unchanged', () => {
    const lines = summaryToCsv(summary(true)).split('\n')
    expect(lines.some((l) => l.includes('spent_usd leaves out GitHub Copilot') && l.includes('no bill yet'))).toBe(true)
    const header = lines.find((l) => l.startsWith('month,'))!
    expect(header).toBe('month,state,budget_usd,claude_usd,github_copilot_usd,microsoft_estimated_usd,spent_usd,forecast_usd')
  })

  it('says nothing when every tool has a bill', () => {
    expect(summaryToCsv(summary(false))).not.toContain('spent_usd leaves out')
  })
})
