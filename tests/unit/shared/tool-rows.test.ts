import { describe, it, expect } from 'vitest'
import { toolRows, type ToolPresence } from '../../../shared/usage/tool-rows'
import type { ByTool, ByToolRow } from '../../../shared/usage/by-tool'

const row = (tool: ByToolRow['tool'], usd: string, extra: Partial<ByToolRow> = {}): ByToolRow => ({
  tool, usd, active_days: 2, ...extra,
})
const byTool: ByTool = { total_usd: '11.00', tools: [row('codex', '10.00'), row('claude', '1.00')] }
const none: ToolPresence = { engagement: false, rateCard: null }

describe('toolRows', () => {
  it("shows the server's amounts as sent, in a fixed tool order", () => {
    expect(toolRows(byTool, none).map((r) => [r.tool, r.label, r.usd])).toEqual([
      ['claude', 'Claude', '1.00'],
      ['codex', 'OpenAI Codex', '10.00'],
    ])
    expect(toolRows(null, none)).toEqual([])
  })

  it('keeps a row for a tool the page has something to say about but no spend for', () => {
    const rows = toolRows(byTool, { ...none, engagement: true })
    expect(rows.find((r) => r.tool === 'github-copilot')).toMatchObject({ usd: '0.00', active_days: 0 })
    expect(rows.find((r) => r.tool === 'github-copilot')!.at_least_usd).toBeUndefined()
  })

  it('never states a firm amount for Codex usage with no price', () => {
    expect(toolRows(null, { ...none, rateCard: { unpriced: true } })[0]).toMatchObject({ usd: '0.00', at_least_usd: '0.00' })
    expect(toolRows(byTool, { ...none, rateCard: { unpriced: true } }).find((r) => r.tool === 'codex')!.at_least_usd).toBe('10.00')
  })

  it('marks a priced Microsoft 365 amount as estimated, never an unpriced one', () => {
    const m365 = (usd: string) => toolRows({ total_usd: usd, tools: [row('m365-copilot', usd)] }, none)[0]!.estimated
    expect(m365('4.00')).toBe(true)
    expect(m365('0.00')).toBe(false)
  })
})
