import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { assignmentCtx } from '../../../assignments/http'
import { myCoverage } from '../../../assignments/read'
import { editFloor } from '../../../assignments/service'
import { requirePreviewOn } from '../../../db/preview-features'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, async (tx) => {
    await requirePreviewOn(tx, 'ai-budget')
    const floor = await editFloor(tx)
    return { assignments: await myCoverage(tx, session.teammateId, ctx, floor), earliestDay: floor }
  })
})
