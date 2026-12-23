import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'
import type { AiBudgetSummary, AiBudgetUnits } from '../../shared/ai-budget/types'

const cell = (v: string | number | boolean | null): string => csvEscape(v === null ? '' : String(v))
const money = (n: number | null): string => (n === null ? '' : n.toFixed(2))
const line = (cells: (string | number | boolean | null)[]): string => cells.map(cell).join(',')

export function summaryToCsv(s: AiBudgetSummary): string {
  const unpricedCodex = s.codex?.unpriced_months ?? []
  const openaiBilled = s.codex === null
  const from = s.openai_bill_from
  const partial = s.months.filter((m) => m.spend_incomplete).map((m) => m.month)
  const unread = partial.filter((m) => from !== undefined && m < from)
  const missed = s.openai_missed_months ?? []
  const floors = partial.filter((m) => !unread.includes(m) && !missed.includes(m))
  const unsettledOpenai = openaiBilled && s.tools.some((t) => t.tool === OPENAI_BILL_PROVIDER && t.settled_through === null)
  const out: string[] = [
    csvMetaLine(`# AI budget ${s.year}, billed lane, UTC days, settled through ${s.clock.settled_through ?? 'no day yet (a tool has no settled day)'}`),
    ...(unsettledOpenai ? [csvMetaLine('# OpenAI has no settled day yet, so the settled day above is for the other tools')] : []),
    csvMetaLine(`# ${s.consumption_note}`),
    csvMetaLine('# Microsoft 365 Copilot dollars are estimated and kept in their own column'),
    openaiBilled
      ? csvMetaLine('# openai_billed_usd is read from OpenAI and not compared with an invoice; it is in spent_usd. Empty means no priced bill for the month, not $0')
      : csvMetaLine(`# openai_codex_indicative_usd is attributed Codex usage at TokenScope rates, not a bill: ${s.codex?.bill_unpriced ? 'OpenAI’s bill is read, but it has no prices yet' : 'no OpenAI bill is connected'}, and it is not in spent_usd or the forecast. A month with unpriced Codex usage shows only its priced part, rounded down to the cent: a lower bound${unpricedCodex.length > 0 ? ` (${unpricedCodex.join(', ')})` : ''}. Empty means unknown (unpriced usage) or a month not yet started, not $0`),
    csvMetaLine(`# Forecast rules: ${s.settle_rule}`),
    ...(s.tools.some((t) => t.no_bill) ? [csvMetaLine(`# spent_usd leaves out ${s.tools.filter((t) => t.no_bill).map((t) => t.label).join(', ')}: no bill yet, so its spend is unknown, not zero`)] : []),
    ...s.forecast.excluded.map((e) => csvMetaLine(`# Left out of the company forecast: ${e.reason}`)),
    ...(floors.length > 0 ? [csvMetaLine(`# OpenAI gave no price for part of its bill in ${floors.join(', ')}: openai_billed_usd and spent_usd are at least what is shown there, and empty is unknown, not $0`)] : []),
    ...(unread.length > 0 ? [csvMetaLine(`# OpenAI's bill is read from ${from}: Codex was used in ${unread.join(', ')} and its cost is unknown, so openai_billed_usd is empty and spent_usd is at least what is shown there`)] : []),
    ...(missed.length > 0 ? [csvMetaLine(`# OpenAI's bill was not read in full in ${missed.join(', ')}: openai_billed_usd and spent_usd are at least what is shown there, and empty is unknown, not $0`)] : []),
    line(['month', 'state', 'budget_usd', 'claude_usd', 'github_copilot_usd', 'microsoft_estimated_usd', openaiBilled ? 'openai_billed_usd' : 'openai_codex_indicative_usd', 'spent_usd', 'forecast_usd']),
  ]
  for (const m of s.months) {
    out.push(line([m.month, m.state, money(m.budget_usd), money(m.anthropic_usd), money(m.github_usd), money(m.microsoft_usd), money(m.openai_usd), money(m.spent_usd), money(m.forecast_usd)]))
  }
  return out.join('\n') + '\n'
}

export function unitsToCsv(u: AiBudgetUnits): string {
  const out: string[] = [
    csvMetaLine(`# AI budget by Business Unit, ${u.period.from} to ${u.period.to} (exclusive), billed lane, UTC days`),
    csvMetaLine('# class: billed-homed = Anthropic chargeback; pooled / chargeback = GitHub Copilot per the finance mode; indicative = Microsoft, estimated, never chargeable'),
    ...(u.units.some((r) => r.figures.some((f) => f.tool === OPENAI_BILL_PROVIDER)) || u.unallocated?.some((l) => l.tool === OPENAI_BILL_PROVIDER)
      ? [csvMetaLine('# openai: billed-homed = OpenAI’s bill, read and not compared with an invoice; chargeable only where charging is on')]
      : []),
    ...(u.unallocated?.some((l) => l.spend_incomplete === 'may-fall')
      ? [csvMetaLine('# openai, Unallocated: it is what is left after people OpenAI gave no price for, so usd can go up or down')]
      : []),
    ...(u.units.some((r) => r.spend_incomplete) || u.unallocated?.some((l) => l.spend_incomplete === true)
      ? [csvMetaLine('# openai with complete = false: OpenAI gave no price for part of it, or part of its bill was not read, so usd is at least what is shown, and empty is unknown, not $0')]
      : []),
    ...(u.clamped_to_owned_units ? [csvMetaLine('# Limited to the Business Units you own')] : []),
    line(['unit_code', 'unit', 'tool', 'class', 'usd', 'unclassified_usd', 'chargeable', 'estimated', 'complete', 'own_budget_usd', 'project_budgets_usd_usage', 'status']),
  ]
  for (const r of u.units) {
    for (const f of r.figures) {
      out.push(line([r.code, r.name, f.label, f.class, money(f.usd), money(f.unclassified_usd), f.chargeable, f.estimated, f.complete, money(r.own_budget_usd), money(r.project_budgets_usd), r.status]))
    }
  }
  for (const l of u.unallocated ?? []) {
    out.push(line(['', 'Unallocated', l.label, l.class, money(l.usd), '', false, l.estimated, !l.spend_incomplete, '', '', l.funding_report_behind ? 'funding report has not caught up' : '']))
  }
  return out.join('\n') + '\n'
}
