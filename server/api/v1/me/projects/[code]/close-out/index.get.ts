import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import { withRequestRls } from '../../../../../../db/request-rls'
import { batchedReads } from '../../../../../../db/batched-reads'
import { loadCloseOut, requireCloseOutProject } from '../../../../../../projects/close-out'
import { requestClock } from '../../../../../../utils/request-clock'
import type { ProjectCloseOutResponse } from '../../../../../../../shared/schemas/project-close-out'

export default defineEventHandler(async (event): Promise<ProjectCloseOutResponse> => {
  const session = await requireAuth(event)
  const code = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!code.success) throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  const clock = requestClock(event)
  return await withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const project = await requireCloseOutProject(tx, session, code.data)
    return loadCloseOut(tx, project, clock)
  }, { isolationLevel: 'repeatable read' })
})
