import { createError, defineEventHandler, setHeader } from 'h3'
import { AiBudgetExportQuery } from '../../../../shared/schemas/ai-budget-views'
import { copilotFinanceMode } from '../../../reports/copilot-mode'
import { summaryToCsv, unitsToCsv } from '../../../ai-budget/csv'
import { buildSummary } from '../../../ai-budget/summary'
import { buildUnits } from '../../../ai-budget/units'
import { getValidated } from '../../../utils/validated-body'
import { withAiBudget } from '../../../ai-budget/request'

export default defineEventHandler(async (event) => {
  const q = await getValidated(event, AiBudgetExportQuery)
  const year = q.month ? Number(q.month.slice(0, 4)) : q.year
  const csv = await withAiBudget(event, { allowOwner: q.report === 'units', year }, async (c) => {
    if (q.report === 'summary') {
      return summaryToCsv(await buildSummary(c.tx, { now: c.now, year: c.year, microsoftOn: c.microsoftOn, selectedTool: null }))
    }
    const r = await buildUnits(c.tx, {
      now: c.now,
      year: c.year,
      month: q.month ?? null,
      unit: null,
      audience: c.audience,
      copilotMode: copilotFinanceMode(),
      microsoftOn: c.microsoftOn,
      people: { limit: 1, cursor: null, q: null },
    })
    return unitsToCsv(r.body)
  })
  if (csv.length === 0) throw createError({ statusCode: 500, statusMessage: 'Empty export' })
  setHeader(event, 'Content-Type', 'text/csv; charset=utf-8')
  setHeader(event, 'Content-Disposition', `attachment; filename="ai-budget-${q.report}-${q.month ?? q.year ?? 'current'}.csv"`)
  return csv
})
