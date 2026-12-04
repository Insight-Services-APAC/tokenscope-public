import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { readValidated } from '../../../../utils/validated-body'
import { applyWorklistBulk } from '../../../../utils/worklist-bulk'
import { WorklistBulkBody } from '#shared/schemas/worklist'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidated(event, WorklistBulkBody)

  return await withRequestRls(event, (tx) => applyWorklistBulk(tx, session.teammateId, body))
})
