import { defineEventHandler } from 'h3'
import { AiBudgetToolsQuery } from '../../../../shared/schemas/ai-budget-views'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { buildTools } from '../../../ai-budget/tools'
import { getValidated } from '../../../utils/validated-body'
import { withAiBudget } from '../../../ai-budget/request'

export default defineEventHandler(async (event) => {
  const q = await getValidated(event, AiBudgetToolsQuery)
  return await withAiBudget(event, { allowOwner: false, year: q.year }, (c) =>
    buildTools(c.tx, { now: c.now, year: c.year, microsoftOn: c.microsoftOn, selectedTool: q.tool ?? null, namesVisible: isPlatformAdmin(c.session.role) }),
  )
})
