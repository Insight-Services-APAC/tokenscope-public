import { defineEventHandler, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { ProjectRequestBody } from '../../../../projects/schemas'
import { createProjectRequestTx } from '../../../../projects/project-requests'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const body = await readValidated(event, ProjectRequestBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    return createProjectRequestTx(tx, session.teammateId, body, { ip, ua })
  })
})
