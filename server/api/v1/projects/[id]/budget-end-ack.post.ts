import { defineEventHandler, createError, getHeader } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { assertProjectManagerOrAdmin, loadProjectTarget } from '../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { readValidated } from '../../../../utils/validated-body'
import { lockProjectRowAt } from '../../../../projects/last-manager'
import { acknowledgeBudgetEnd } from '../../../../projects/budget-end'
import { requestClock } from '../../../../utils/request-clock'
import { clientAddress } from '../../../../utils/client-address'
import { isRealUtcDay } from '../../../../../shared/schemas/activity'

const Body = z.object({
  budget_end_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealUtcDay, 'not a real calendar day'),
})

// why(rbac): the project's managers (or an admin of its region) say a budget is meant to end; the authority is checked at the post-lock instant, as the other manager writes do.
export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const body = await readValidated(event, Body)
  const clock = requestClock(event)

  return await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    const lockedAt = await lockProjectRowAt(tx, id, clock.now)
    await assertProjectManagerOrAdmin(event, tx, proj, lockedAt)
    return await acknowledgeBudgetEnd(tx, {
      projectId: id,
      budgetEndDay: body.budget_end_day,
      actorTeammateId: caller.teammateId,
      clock,
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
  })
})
