import { defineEventHandler } from 'h3'
import { AiBudgetSummaryQuery } from '../../../../shared/schemas/ai-budget-views'
import { buildSummary } from '../../../ai-budget/summary'
import { getValidated } from '../../../utils/validated-body'
import { withAiBudget } from '../../../ai-budget/request'

export default defineEventHandler(async (event) => {
  const q = await getValidated(event, AiBudgetSummaryQuery)
  return await withAiBudget(event, { allowOwner: false, year: q.year }, (c) =>
    buildSummary(c.tx, { now: c.now, year: c.year, microsoftOn: c.microsoftOn, selectedTool: q.tool ?? null }),
  )
})
