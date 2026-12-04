import { defineEventHandler, getHeader } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { BudgetYearPut } from '../../../../shared/schemas/ai-budget'
import { readValidated } from '../../../utils/validated-body'
import { requireBudgetsOn, writeYear } from '../../../ai-budget/budgets'
import { clientAddress } from '../../../utils/client-address'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidated(event, BudgetYearPut)
  const ctx = {
    ip: clientAddress(event) ?? null,
    ua: getHeader(event, 'user-agent') ?? null,
  }
  return await withRequestRls(event, async (tx) => {
    await requireBudgetsOn(tx)
    const out = await writeYear(tx, session, body, ctx)
    return { level: body.level, year: body.year, ...out }
  })
})
