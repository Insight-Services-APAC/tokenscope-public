import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { endedProjectExpr } from '../db/project-predicates'
import { ladderEndedProjectSql, onLadderSql } from '../usage/ladder'
import { assertDaysNotArchived, lockArchiveFloor } from '../usage/archive-guard'
import { assertMayTagTo, frozenOnEndedError, rebuildSpanWhereAssigned } from '../usage/own-choice'
import { NO_RECORD_TYPE, type TagAxes } from '../utils/tag-session'
import { M365_TOOL } from './people'
import { m365SessionUsableSql } from './sessions'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export async function tagM365SessionTx(
  tx: Tx,
  teammateId: string,
  sessionId: string,
  axes: TagAxes,
  opts: { actorSystem?: string } = {},
): Promise<{ id: string; tagged: true }> {
  const { setProject, projectVal, setActivity, activityVal } = axes
  await lockArchiveFloor(tx)
  const [row] = [
    ...(await tx.execute<{ id: string; day: string; dismissed: boolean; own_ended: string | null; ladder_ended: string | null }>(sql`
      SELECT s.id::text AS id, s.day::text AS day, s.dismissed_at IS NOT NULL AS dismissed,
             (SELECT px.code FROM project px WHERE px.id = s.project_id AND ${endedProjectExpr('px')}) AS own_ended,
             CASE WHEN ${onLadderSql(sql`s.project_id`, sql`s.project_basis`)}
                  THEN ${ladderEndedProjectSql(sql`s.teammate_id`, sql`${M365_TOOL}::text`, sql`s.day`)} END AS ladder_ended
        FROM m365_session s
       WHERE s.id = ${sessionId}::uuid AND s.teammate_id = ${teammateId}::uuid
         AND ${m365SessionUsableSql(sql`s`)}
         FOR UPDATE OF s`)),
  ]
  if (!row) throw createError({ statusCode: 404, statusMessage: 'Session not found or not yours', data: { type: NO_RECORD_TYPE } })

  if (setProject) {
    const endedCode = row.own_ended ?? row.ladder_ended
    if (endedCode !== null) throw frozenOnEndedError('session', endedCode)
  }
  await assertDaysNotArchived(tx, [row.day])
  if (setProject && projectVal !== null) {
    await assertMayTagTo(tx, teammateId, projectVal, [{ tool: M365_TOOL, day: row.day }], 'usage')
    const [target] = await tx.execute<{ ended: boolean }>(sql`
      SELECT ${endedProjectExpr('p')} AS ended FROM project p WHERE p.id = ${projectVal}::uuid FOR UPDATE`)
    if (target?.ended) throw createError({ statusCode: 409, statusMessage: 'That budget has ended; pick an active one.' })
  }

  const sets = [
    sql`tagged_at = now()`,
    sql`tagged_by = ${teammateId}::uuid`,
    sql`dismissed_at = NULL`,
    sql`dismissed_credits = NULL`,
    sql`dismissed_cost_usd = NULL`,
    sql`updated_at = now()`,
  ]
  if (setProject) {
    sets.push(sql`project_id = ${projectVal}::uuid`)
    sets.push(sql`project_basis = ${projectVal === null ? 'person-none' : 'person-tag'}`)
  } else if (row.dismissed) {
    sets.push(sql`project_basis = NULL`)
  }
  if (setActivity) sets.push(sql`activity = ${activityVal}`)
  await tx.execute(sql`UPDATE m365_session SET ${sql.join(sets, sql`, `)} WHERE id = ${sessionId}::uuid`)
  if (setProject) await rebuildSpanWhereAssigned(tx, teammateId, [row.day])

  await recordAuditEvent(tx, {
    eventType: 'm365-session-tagged',
    actorTeammateId: teammateId,
    ...(opts.actorSystem ? { actorSystem: opts.actorSystem } : {}),
    subjectKind: 'm365-session',
    subjectId: sessionId,
    payload: {
      ...(setProject ? { project_id: projectVal } : {}),
      ...(setActivity ? { activity: activityVal } : {}),
    },
  })
  return { id: sessionId, tagged: true }
}
