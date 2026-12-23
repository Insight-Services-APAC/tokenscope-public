import type { ByTool, ByToolRow } from './by-tool'
import { AI_TOOL_CLASSES, AI_TOOL_LABEL, type AiToolClass } from './me-ai-budget'
import { TOOL_ROW_RULES } from './provider-family'

export interface ToolRow extends ByToolRow {
  label: string
  estimated: boolean
}

export interface ToolPresence {
  engagement: boolean
  rateCard: { unpriced: boolean } | null
}

// why(invariant): a tool the page has something to say about, but no recorded spend for, still gets its row; its amount is $0.00, or unknown when what it has carries no price.
function placeholder(tool: AiToolClass, unpriced: boolean): ByToolRow {
  return { tool, usd: '0.00', ...(unpriced ? { at_least_usd: '0.00' } : {}), active_days: 0 }
}

export function toolRows(byTool: ByTool | null | undefined, present: ToolPresence): ToolRow[] {
  const rows: ToolRow[] = []
  for (const tool of AI_TOOL_CLASSES) {
    let row = byTool?.tools.find((t) => t.tool === tool)
    const { rowWithoutSpend, estimated } = TOOL_ROW_RULES[tool]
    if (!row && rowWithoutSpend === 'engagement' && present.engagement) row = placeholder(tool, false)
    if (rowWithoutSpend === 'rate-card' && present.rateCard) {
      row ??= placeholder(tool, present.rateCard.unpriced)
      if (present.rateCard.unpriced && row.at_least_usd === undefined) row = { ...row, at_least_usd: row.usd }
    }
    if (!row) continue
    rows.push({ ...row, label: AI_TOOL_LABEL[tool], estimated: estimated && Number(row.usd) > 0 })
  }
  return rows
}
