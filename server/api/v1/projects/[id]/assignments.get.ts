import { defineEventHandler, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { assignmentCtx, requireAssignmentsOn } from '../../../../assignments/http'
import { mayAssignAnyone, runsProject } from '../../../../assignments/authority'
import { projectAssignmentLines } from '../../../../assignments/read'
import { problem } from '../../../../assignments/service'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, async (tx) => {
    const [p] = await tx.execute<{ member: boolean; ended: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM project_assignment pa
                      WHERE pa.project_id = p.id AND pa.teammate_id = ${session.teammateId}::uuid
                        AND pa.effective @> ${ctx.at}::timestamptz) AS member,
             (p.end_date IS NOT NULL AND p.end_date <= ${ctx.at}::timestamptz) AS ended
        FROM project p WHERE p.id = ${id}::uuid`)
    if (!p) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    const runs = await runsProject(tx, session, id, ctx.at)
    if (!p.member && !runs) {
      throw problem(403, 'Forbidden', "Only this project's people, its managers or an admin can see its assignments.")
    }
    const { lines, more } = await projectAssignmentLines(tx, id, ctx.today)
    return {
      lines,
      more,
      canAssign: await mayAssignAnyone(tx, session),
      runsProject: runs,
      projectEnded: p.ended,
    }
  })
})
