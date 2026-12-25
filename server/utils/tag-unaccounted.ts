import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { endedProjectExpr } from '../db/project-predicates'
import { ladderEndedProjectSql, onLadderSql } from '../usage/ladder'
import { assertDaysNotArchived, lockArchiveFloor } from '../usage/archive-guard'
import { assertMayTagTo, frozenOnEndedError, rebuildSpanWhereAssigned, releaseDaysToLadder } from '../usage/own-choice'
import { NO_RECORD_TYPE, type TagAxes } from './tag-session'
import { m365RowVisibleSql } from '../m365/people'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface TagUnaccountedResult {
  id: string
  tagged: true
}

export async function tagUnaccountedTx(
  tx: Tx,
  teammateId: string,
  recordId: string,
  axes: TagAxes,
  opts: { actorSystem?: string } = {},
): Promise<TagUnaccountedResult> {
  const { setProject, projectVal, setActivity, activityVal } = axes
  await lockArchiveFloor(tx)

  const owned = await tx.execute<{
    id: string
    tool: string
    day: string
    dismissed: boolean
    own_ended: string | null
    ladder_ended: string | null
  }>(sql`
    SELECT uu.id::text AS id, uu.tool, uu.day::text AS day, uu.dismissed_at IS NOT NULL AS dismissed,
           (SELECT px.code FROM project px WHERE px.id = uu.project_id AND ${endedProjectExpr('px')}) AS own_ended,
           CASE WHEN ${onLadderSql(sql`uu.project_id`, sql`uu.project_basis`)}
                THEN ${ladderEndedProjectSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`)} END AS ladder_ended
      FROM unaccounted_usage uu
     WHERE uu.id = ${recordId}::uuid AND uu.teammate_id = ${teammateId}::uuid
       AND ${m365RowVisibleSql(sql`uu.tool`)}
       FOR UPDATE OF uu
  `)
  const row = [...owned][0]
  if (!row) {
    throw createError({ statusCode: 404, statusMessage: 'Record not found or not yours', data: { type: NO_RECORD_TYPE } })
  }

  if (setProject) {
    const endedCode = row.own_ended ?? row.ladder_ended
    if (endedCode !== null) throw frozenOnEndedError('day', endedCode)
  }
  await assertDaysNotArchived(tx, [row.day])

  if (setProject && projectVal !== null) {
    // why(security): check the gate before reading the project row so a person with no standing learns nothing about a project id.
    await assertMayTagTo(tx, teammateId, projectVal, [{ tool: row.tool, day: row.day }], 'usage')

    const [target] = await tx.execute<{ ended: boolean }>(sql`
      SELECT ${endedProjectExpr('p')} AS ended
        FROM project p WHERE p.id = ${projectVal}::uuid
       FOR UPDATE
    `)
    if (target?.ended) {
      throw createError({ statusCode: 409, statusMessage: 'That budget has ended; pick an active one.' })
    }
  }

  const sets = [
    sql`tagged_at = now()`,
    sql`tagged_by = ${teammateId}::uuid`,
    sql`dismissed_at = NULL`,
    sql`dismissed_cost_usd = NULL`,
  ]
  if (setProject) {
    sets.push(sql`project_id = ${projectVal}::uuid`)
    sets.push(sql`project_basis = ${projectVal === null ? 'person-none' : 'person-tag'}`)
  }
  if (setActivity) sets.push(sql`activity = ${activityVal}`)
  await tx.execute(sql`UPDATE unaccounted_usage SET ${sql.join(sets, sql`, `)} WHERE id = ${recordId}::uuid`)
  if (!setProject && row.dismissed) await releaseDaysToLadder(tx, teammateId, [recordId])
  if (setProject) await rebuildSpanWhereAssigned(tx, teammateId, [row.day])

  await recordAuditEvent(tx, {
    eventType: 'unaccounted-usage-tagged',
    actorTeammateId: teammateId,
    ...(opts.actorSystem ? { actorSystem: opts.actorSystem } : {}),
    subjectKind: 'unaccounted-usage',
    subjectId: recordId,
    payload: {
      ...(setProject ? { project_id: projectVal } : {}),
      ...(setActivity ? { activity: activityVal } : {}),
    },
  })

  return { id: recordId, tagged: true }
}
