import { defineEventHandler, createError, getHeader } from 'h3'
import { requireAuth } from '../../../../../../auth/rbac'
import { assertProjectManagerOrAdmin, loadProjectTarget } from '../../../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { withRequestRls } from '../../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../../utils/require-uuid-param'
import { readValidated } from '../../../../../../utils/validated-body'
import { requestClock } from '../../../../../../utils/request-clock'
import { lockProjectRowAt } from '../../../../../../projects/last-manager'
import { decideBudgetRequest } from '../../../../../../projects/budget-requests'
import { BudgetRequestApproveBody } from '../../../../../../../shared/schemas/project-budget'
import { clientAddress } from '../../../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const reqId = requireUuidParam(event, 'reqId', 'budget request id')
  const body = await readValidated(event, BudgetRequestApproveBody)
  const requestAt = requestClock(event).now
  const ipAddress = clientAddress(event) ?? null
  const userAgent = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    const at = await lockProjectRowAt(tx, id, requestAt)
    const via = await assertProjectManagerOrAdmin(event, tx, proj, at)
    return decideBudgetRequest(tx, {
      projectId: id,
      requestId: reqId,
      deciderId: session.teammateId,
      via,
      deciderName: session.displayName || session.email,
      decision: { kind: 'approve', amountUsd: body.amount_usd, note: body.note || undefined, acknowledgedWarning: body.acknowledged_warning },
      at,
      ipAddress,
      userAgent,
    })
  })
})
