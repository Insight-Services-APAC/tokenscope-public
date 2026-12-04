import { createError, defineEventHandler, getQuery, getRouterParam, setHeader } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import { withRequestRls } from '../../../../../../db/request-rls'
import { batchedReads } from '../../../../../../db/batched-reads'
import { closeOutCsv, loadStatement, requireStatementProject } from '../../../../../../projects/close-out'
import { resolveStatementRange } from '../../../../../../projects/statement-range'
import { requestClock } from '../../../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const code = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!code.success) throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  const clock = requestClock(event)
  const range = resolveStatementRange(getQuery(event), clock)
  return await withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const project = await requireStatementProject(tx, session, code.data)
    const statement = await loadStatement(tx, project, clock, range)
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    setHeader(event, 'content-disposition', `attachment; filename="tokenscope-project-${project.code}-statement-${range.from}-to-${range.to}.csv"`)
    return closeOutCsv(statement)
  }, { isolationLevel: 'repeatable read' })
})
