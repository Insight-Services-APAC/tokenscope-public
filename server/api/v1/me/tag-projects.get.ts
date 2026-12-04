import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { requireAssignmentsOn } from '../../../assignments/http'
import { getValidated } from '../../../utils/validated-body'
import { assignedTagProjects, sessionTagCells, type UsageCell } from '../../../usage/own-choice'
import { M365_TOOL, m365RowVisibleSql } from '../../../m365/people'
import { m365SessionUsableSql } from '../../../m365/sessions'

const Query = z
  .object({
    session: z.string().min(1).max(256).optional(),
    day: z.string().uuid().optional(),
    m365_session: z.string().uuid().optional(),
  })
  .refine((q) => [q.session, q.day, q.m365_session].filter(Boolean).length <= 1, {
    message: 'Give session, day or m365_session, not several.',
  })

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const q = await getValidated(event, Query)
  return await withRequestRls(event, async (rls) => {
    const tx = rls as unknown as PostgresJsDatabase<Record<string, unknown>>
    let cells: UsageCell[] = []
    if (q.session) {
      cells = (await sessionTagCells(tx, session.teammateId, q.session)).movable.map((c) => ({ tool: c.tool, day: c.day }))
    } else if (q.day) {
      cells = [
        ...(await tx.execute<{ tool: string; day: string }>(sql`
          SELECT uu.tool, uu.day::text AS day
            FROM unaccounted_usage uu
           WHERE uu.id = ${q.day}::uuid AND uu.teammate_id = ${session.teammateId}::uuid
             AND ${m365RowVisibleSql(sql`uu.tool`)}`)),
      ]
    }
    if (q.m365_session) {
      cells = [
        ...(await tx.execute<{ tool: string; day: string }>(sql`
          SELECT ${M365_TOOL}::text AS tool, s.day::text AS day
            FROM m365_session s
           WHERE s.id = ${q.m365_session}::uuid AND s.teammate_id = ${session.teammateId}::uuid
             AND ${m365SessionUsableSql(sql`s`)}`)),
      ]
    }
    return { projects: await assignedTagProjects(tx, session.teammateId, cells) }
  })
})
