import { createError, defineEventHandler, getRouterParam, setHeader } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import { withRequestRls } from '../../../../../../db/request-rls'
import { batchedReads } from '../../../../../../db/batched-reads'
import { closeOutCsv, loadCloseOut, requireCloseOutProject } from '../../../../../../projects/close-out'
import { requestClock } from '../../../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const code = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!code.success) throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  const clock = requestClock(event)
  return await withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const project = await requireCloseOutProject(tx, session, code.data)
    const closeOut = await loadCloseOut(tx, project, clock)
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    setHeader(event, 'content-disposition', `attachment; filename="tokenscope-project-${project.code}-close-out.csv"`)
    return closeOutCsv(closeOut)
  }, { isolationLevel: 'repeatable read' })
})
