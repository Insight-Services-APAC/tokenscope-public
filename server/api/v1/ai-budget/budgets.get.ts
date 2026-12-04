import { defineEventHandler, getQuery, createError } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { requestClock } from '../../../utils/request-clock'
import { BudgetYearQuery } from '../../../../shared/schemas/ai-budget'
import { enabledBudgetTools, readYear, requireBudgetsOn, resolveBudgetScope } from '../../../ai-budget/budgets'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const parsed = BudgetYearQuery.safeParse(getQuery(event))
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'year must be a four-digit year' })
  const clock = requestClock(event)
  const defaultYear = Number(clock.today.slice(0, 4))
  const year = parsed.data.year ?? defaultYear

  return await withRequestRls(event, async (tx) => {
    await requireBudgetsOn(tx)
    const scope = await resolveBudgetScope(tx, session)
    const tools = await enabledBudgetTools(tx)
    const read = await readYear(tx, year, scope, tools)
    return {
      year,
      default_year: defaultYear,
      can_set_company: scope.company,
      tool_options: scope.company ? tools : [],
      ...read,
    }
  })
})
