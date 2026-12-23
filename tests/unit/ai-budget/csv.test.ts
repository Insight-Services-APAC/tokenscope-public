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
      { month: '2026-01', state: 'billed', budget_usd: 100, anthropic_usd: 10, github_usd: null, microsoft_usd: null, openai_usd: 4.5, spent_usd: 10, forecast_usd: 10 },
    ],
  }) as unknown as AiBudgetSummary

describe('summaryToCsv: spent_usd says what it leaves out (issue 849)', () => {
  it('names a tool with no bill in a comment line above the header, so the column set is unchanged', () => {
    const lines = summaryToCsv(summary(true)).split('\n')
    expect(lines.some((l) => l.includes('spent_usd leaves out GitHub Copilot') && l.includes('no bill yet'))).toBe(true)
    const header = lines.find((l) => l.startsWith('month,'))!
    expect(header).toBe('month,state,budget_usd,claude_usd,github_copilot_usd,microsoft_estimated_usd,openai_codex_indicative_usd,spent_usd,forecast_usd')
  })

  it('says nothing when every tool has a bill', () => {
    expect(summaryToCsv(summary(false))).not.toContain('spent_usd leaves out')
  })

  it('carries Codex as an indicative column kept out of spent_usd, and leaves an unknown month empty', () => {
    const s = summary(false)
    s.months.push({ month: '2026-02', state: 'billed', budget_usd: 100, anthropic_usd: 10, github_usd: null, microsoft_usd: null, openai_usd: null, spent_usd: 10, forecast_usd: 10 })
    const csv = summaryToCsv(s)
    const rows = csv.split('\n')
    expect(rows).toContain('2026-01,billed,100.00,10.00,,,4.50,10.00,10.00')
    expect(rows).toContain('2026-02,billed,100.00,10.00,,,,10.00,10.00')
    expect(csv).toContain('no OpenAI bill is connected')
  })

  it('does not say that no bill is connected once a bill with no prices is read', () => {
    const csv = summaryToCsv({ ...summary(false), codex: { indicative_usd: 4.5, unpriced_months: [], bill_unpriced: true, note: 'n' } } as AiBudgetSummary)
    expect(csv).toContain('it has no prices yet, and it is not in spent_usd or the forecast')
    expect(csv).not.toContain('no OpenAI bill is connected')
    expect(csv).toContain('openai_codex_indicative_usd,spent_usd')
  })

  it('says a month with unpriced Codex usage is a lower bound and names it, without changing the columns', () => {
    const s = { ...summary(false), codex: { indicative_usd: 4.5, unpriced_months: ['2026-01'], note: 'n' } } as AiBudgetSummary
    const lines = summaryToCsv(s).split('\n')
    const meta = lines.find((l) => l.includes('openai_codex_indicative_usd is'))!
    expect(meta).toContain('A month with unpriced Codex usage shows only its priced part, rounded down to the cent: a lower bound (2026-01)')
    expect(meta).toContain('Empty means unknown (unpriced usage) or a month not yet started, not $0')
    expect(lines.find((l) => l.startsWith('month,'))).toBe('month,state,budget_usd,claude_usd,github_copilot_usd,microsoft_estimated_usd,openai_codex_indicative_usd,spent_usd,forecast_usd')
    expect(lines).toContain('2026-01,billed,100.00,10.00,,,4.50,10.00,10.00')
  })
})
