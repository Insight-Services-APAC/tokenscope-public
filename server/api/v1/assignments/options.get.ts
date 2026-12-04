import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { assignmentCtx, requireAssignmentsOn } from '../../../assignments/http'
import { hasOrgTree, isAssignAdmin, mayAssignAnyone, peopleAuthorityPredicate } from '../../../assignments/authority'
import { editFloor } from '../../../assignments/service'
import { HOLDING_UNIT_TYPE } from '../../../../shared/placement/holding-nodes'
import type { AssignmentOptions, AssignmentUnitOption } from '../../../../shared/schemas/usage-assignment'

const UNITS_MAX = 5000

export default defineEventHandler(async (event): Promise<AssignmentOptions> => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, async (tx) => {
    const orgTree = await hasOrgTree(tx)
    const canAssign = orgTree ? await mayAssignAnyone(tx, session) : isAssignAdmin(session)
    const units =
      orgTree && canAssign
        ? await tx.execute<AssignmentUnitOption & Record<string, unknown>>(sql`
            SELECT u.id::text AS id, u.display_name AS name, r.code AS "regionCode", nlevel(u.path) AS depth,
                   (SELECT COUNT(*)::int
                      FROM org_unit pu
                      JOIN teammate tm ON tm.org_unit_id = pu.id AND NOT tm.provisional
                     WHERE pu.path <@ u.path AND pu.region_id = u.region_id) AS people
              FROM org_unit u JOIN region r ON r.id = u.region_id
             WHERE u.retired_at IS NULL AND u.unit_type <> ${HOLDING_UNIT_TYPE}
               AND ${peopleAuthorityPredicate(session, 'u')}
             ORDER BY r.code, u.path
             LIMIT ${UNITS_MAX + 1}`)
        : []
    const tools = await tx.execute<{ tool: string }>(sql`SELECT tool FROM usage_tool ORDER BY tool`)
    return {
      canAssign,
      orgTree,
      units: [...units]
        .slice(0, UNITS_MAX)
        .map((u) => ({ id: u.id, name: u.name, regionCode: u.regionCode, depth: Number(u.depth), people: Number(u.people) })),
      unitsMore: [...units].length > UNITS_MAX,
      tools: [...tools].map((t) => t.tool),
      earliestDay: await editFloor(tx),
      today: ctx.today,
    }
  })
})
