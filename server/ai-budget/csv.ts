import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import type { AiBudgetSummary, AiBudgetUnits } from '../../shared/ai-budget/types'

const cell = (v: string | number | boolean | null): string => csvEscape(v === null ? '' : String(v))
const money = (n: number | null): string => (n === null ? '' : n.toFixed(2))
const line = (cells: (string | number | boolean | null)[]): string => cells.map(cell).join(',')

export function summaryToCsv(s: AiBudgetSummary): string {
  const out: string[] = [
    csvMetaLine(`# AI budget ${s.year}, billed lane, UTC days, settled through ${s.clock.settled_through ?? 'no day yet (a tool has no settled day)'}`),
    csvMetaLine(`# ${s.consumption_note}`),
    csvMetaLine('# Microsoft 365 Copilot dollars are estimated and kept in their own column'),
    csvMetaLine(`# Forecast rules: ${s.settle_rule}`),
    ...(s.tools.some((t) => t.no_bill) ? [csvMetaLine(`# spent_usd leaves out ${s.tools.filter((t) => t.no_bill).map((t) => t.label).join(', ')}: no bill yet, so its spend is unknown, not zero`)] : []),
    ...s.forecast.excluded.map((e) => csvMetaLine(`# Left out of the company forecast: ${e.reason}`)),
    line(['month', 'state', 'budget_usd', 'claude_usd', 'github_copilot_usd', 'microsoft_estimated_usd', 'spent_usd', 'forecast_usd']),
  ]
  for (const m of s.months) {
    out.push(line([m.month, m.state, money(m.budget_usd), money(m.anthropic_usd), money(m.github_usd), money(m.microsoft_usd), money(m.spent_usd), money(m.forecast_usd)]))
  }
  return out.join('\n') + '\n'
}

export function unitsToCsv(u: AiBudgetUnits): string {
  const out: string[] = [
    csvMetaLine(`# AI budget by Business Unit, ${u.period.from} to ${u.period.to} (exclusive), billed lane, UTC days`),
    csvMetaLine('# class: billed-homed = Anthropic chargeback; pooled / chargeback = GitHub Copilot per the finance mode; indicative = Microsoft, estimated, never chargeable'),
    ...(u.clamped_to_owned_units ? [csvMetaLine('# Limited to the Business Units you own')] : []),
    line(['unit_code', 'unit', 'tool', 'class', 'usd', 'unclassified_usd', 'chargeable', 'estimated', 'complete', 'own_budget_usd', 'project_budgets_usd_usage', 'status']),
  ]
  for (const r of u.units) {
    for (const f of r.figures) {
      out.push(line([r.code, r.name, f.label, f.class, money(f.usd), money(f.unclassified_usd), f.chargeable, f.estimated, f.complete, money(r.own_budget_usd), money(r.project_budgets_usd), r.status]))
    }
  }
  for (const l of u.unallocated ?? []) {
    out.push(line(['', 'Unallocated', l.label, l.class, money(l.usd), '', false, l.estimated, true, '', '', l.funding_report_behind ? 'funding report has not caught up' : '']))
  }
  return out.join('\n') + '\n'
}
