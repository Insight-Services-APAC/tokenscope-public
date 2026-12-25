import { createError } from 'h3'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { endedProjectExpr } from '../db/project-predicates'
import { sessionTagXactLock } from '../db/advisory-lock'
import { ladderEndedProjectSql, ladderSharesSql, onLadderSql, unplacedMoneyShareSql } from '../usage/ladder'
import { M365_TOOL } from '../m365/people'
import { m365SessionUsableSql } from '../m365/sessions'
import { assertDaysNotArchived, lockArchiveFloor, sessionDays } from '../usage/archive-guard'
import {
  assertMayTagTo,
  frozenOnEndedError,
  rebuildSpanWhereAssigned,
  releaseSessionsToLadder,
  sessionTagCells,
  type SessionCell,
} from '../usage/own-choice'
import { codexMissingRate } from '../usage/codex-pricing'
import { rateCardToolsSql, sessionPriceMayBeMissingSql } from '../../shared/usage/provider-capabilities'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const NO_RECORD_TYPE = 'https://tokenscope.example.com/errors/no-record'

const AR_ON_LADDER = onLadderSql(sql`ar.project_id`, sql`ar.project_basis`)

// why(invariant): the write and the preview share this predicate so they cannot disagree on which rows move.
function notFrozenCellsSql(frozenCells: readonly SessionCell[]) {
  return frozenCells.length === 0
    ? sql``
    : sql`AND NOT (${AR_ON_LADDER} AND (ar.tool, (ar.ts_event AT TIME ZONE 'UTC')::date) IN (${sql.join(
        frozenCells.map((c) => sql`(${c.tool}, ${c.day}::date)`),
        sql`, `,
      )}))`
}

export interface TagAxes {
  setProject: boolean
  projectVal: string | null
  setActivity: boolean
  activityVal: string | null
}

export interface TagResult {
  assigned: true
  session_id: string
  project_id: string | null
  project_code: string | null
  activity: string | null
  attribution: 'updated'
  kept_on_ended: { project_code: string; days: number } | null
}

// why(invariant): a whole-session correction wins over every stretch except one a person set; clearing it hands the rows back to the stretch holding their timestamp, and a row in no stretch goes null as before.
// why(invariant): `ownToo` is the person correcting the whole session they see as one: their newest choice also replaces their own earlier labels, on the rows and on the stretches that place later rows.
async function activityWrite(tx: Tx, teammateId: string, conversationId: string, activityVal: string | null, ownToo: boolean) {
  const stretchOf = (column: SQL) => sql`(
    SELECT ${column} FROM work_stretch ws
     WHERE ws.claude_session_id = ar.claude_session_id AND ws.teammate_id = ar.teammate_id
       AND ws.ts_from <= ar.ts_event
     ORDER BY ws.ts_from DESC, ws.created_at DESC LIMIT 1)`
  if (ownToo) {
    // why(invariant): a stretch with no activity is only ever detection's, so a cleared label stops being the person's.
    await tx.execute(sql`
      UPDATE work_stretch SET activity = ${activityVal}, use_case = NULL,
             source = CASE WHEN ${activityVal}::text IS NULL THEN 'detection' ELSE source END
       WHERE claude_session_id = ${conversationId} AND teammate_id = ${teammateId}::uuid AND source = 'person'`)
  }
  return {
    activity: activityVal === null ? sql`CASE WHEN ar.work_source IS NULL THEN NULL ELSE ${stretchOf(sql`ws.activity`)} END` : sql`${activityVal}`,
    useCase: activityVal === null ? sql`CASE WHEN ar.work_source IS NULL THEN NULL ELSE ${stretchOf(sql`ws.use_case`)} END` : sql`NULL`,
    source: ownToo && activityVal === null ? sql`CASE WHEN ar.work_source = 'person' THEN 'detection' ELSE ar.work_source END` : null,
    rows: ownToo ? sql`TRUE` : sql`ar.work_source IS DISTINCT FROM 'person'`,
  }
}

export async function tagSessionTx(
  tx: Tx,
  teammateId: string,
  conversationId: string,
  axes: TagAxes,
  opts: {
    actorSystem: string
    clientId?: string | null
    ownToo?: boolean
  },
): Promise<TagResult> {
  const { setProject, projectVal, setActivity, activityVal } = axes

  await lockArchiveFloor(tx)
  await tx.execute(sessionTagXactLock(conversationId, teammateId))

  // why(security): ownership uses explicit teammate_id filters, not RLS.
  const [owned] = await tx.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n
    FROM attribution_record
    WHERE claude_session_id = ${conversationId} AND teammate_id = ${teammateId}::uuid
  `)
  if (!owned || Number(owned.n) === 0) {
    throw createError({ statusCode: 403, statusMessage: 'Session does not belong to you, or is not recorded yet', data: { type: NO_RECORD_TYPE } })
  }

  const [assignment] = await tx.execute<{
    project_id: string | null
    activity: string | null
    dismissed: boolean
    no_project: boolean
  }>(sql`
    SELECT project_id::text AS project_id, activity, dismissed_at IS NOT NULL AS dismissed, no_project
    FROM session_assignment
    WHERE claude_session_id = ${conversationId} AND teammate_id = ${teammateId}::uuid
    LIMIT 1
  `)
  let currentProject: string | null = assignment?.project_id ?? null
  const currentActivity: string | null = assignment?.activity ?? null
  // why(invariant): an assignment that names no project (an activity only) leaves the rows where they were placed, so the answer and the audit name the ledger's project.
  if (!assignment || (assignment.project_id === null && !assignment.no_project)) {
    const [ledger] = await tx.execute<{ project_id: string | null }>(sql`
      SELECT MAX(ar.project_id::text) AS project_id
      FROM attribution_record ar
      WHERE ar.claude_session_id = ${conversationId} AND ar.teammate_id = ${teammateId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM project px
           WHERE px.id = ar.project_id AND ${endedProjectExpr('px')}
        )
    `)
    currentProject = ledger?.project_id ?? null
  }

  await assertDaysNotArchived(tx, await sessionDays(tx, teammateId, [conversationId]))

  let frozenCells: SessionCell[] = []
  let keptOnEnded: TagResult['kept_on_ended'] = null
  let movableCells: SessionCell[] = []
  if (setProject) {
    const cells = await sessionTagCells(tx, teammateId, conversationId)
    frozenCells = cells.frozen
    movableCells = cells.movable
    if (frozenCells.length > 0) {
      const code = frozenCells.map((c) => c.ended_code as string).sort()[0]!
      if (movableCells.length === 0) throw frozenOnEndedError('session', code)
      keptOnEnded = { project_code: code, days: new Set(frozenCells.map((c) => c.day)).size }
    }
  }

  let cou: string | null = null
  let projCode: string | null = null
  if (setProject && projectVal !== null) {
    // why(security): check the gate before reading the project row so an unknown and a real unrelated project id both return the identical 403.
    await assertMayTagTo(
      tx,
      teammateId,
      projectVal,
      movableCells.map((c) => ({ tool: c.tool, day: c.day })),
      'sessions',
    )

    const [p] = await tx.execute<{ code: string; cost_owning_unit_id: string; ended: boolean }>(sql`
      SELECT code, cost_owning_unit_id::text AS cost_owning_unit_id, ${endedProjectExpr('project')} AS ended
      FROM project WHERE id = ${projectVal}::uuid LIMIT 1
      FOR UPDATE
    `)
    if (!p) throw createError({ statusCode: 404, statusMessage: 'Budget not found' })
    if (p.ended) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Budget has ended',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Budget has ended',
          status: 409,
          detail: `Budget '${p.code}' has ended and can't receive new tags. Re-tag to its successor instead.`,
        },
      })
    }
    projCode = p.code
    cou = p.cost_owning_unit_id
  }

  if (!setProject && assignment?.dismissed) await releaseSessionsToLadder(tx, teammateId, [conversationId])
  const label = setActivity ? await activityWrite(tx, teammateId, conversationId, activityVal, opts.ownToo === true) : null
  // why(perf): both axes are one write of the session's rows; each column keeps its value on a row its own axis does not move.
  const moves = sql`(NOT EXISTS (SELECT 1 FROM project px WHERE px.id = ar.project_id AND ${endedProjectExpr('px')}) ${notFrozenCellsSql(frozenCells)})`
  const sets: SQL[] = []
  const touched: SQL[] = []
  const only = (when: SQL, value: SQL, column: string) => sql`${sql.raw(column)} = CASE WHEN ${when} THEN ${value} ELSE ar.${sql.raw(column)} END`
  if (setProject) {
    sets.push(
      only(moves, sql`${projectVal}::uuid`, 'project_id'),
      only(moves, sql`${cou}::uuid`, 'cost_owning_unit_id'),
      only(moves, sql`${projectVal === null ? 'person-none' : 'person-tag'}`, 'project_basis'),
    )
    touched.push(moves)
  }
  if (label) {
    sets.push(only(label.rows, label.activity, 'activity'), only(label.rows, label.useCase, 'use_case'))
    // why(invariant): a cleared label stops being a personal one on the row, as on its stretch, so a later choice for the session reaches it.
    if (label.source) sets.push(only(label.rows, label.source, 'work_source'))
    touched.push(label.rows)
  }
  if (sets.length > 0) {
    await tx.execute(sql`
      UPDATE attribution_record ar SET ${sql.join(sets, sql`, `)}, ts_recorded = now()
       WHERE ar.claude_session_id = ${conversationId} AND ar.teammate_id = ${teammateId}::uuid
         AND (${sql.join(touched, sql` OR `)})
    `)
  }
  if (setProject) await rebuildSpanWhereAssigned(tx, teammateId, movableCells.map((c) => c.day))

  const finalProject = setProject ? projectVal : currentProject
  const finalNoProject = setProject ? projectVal === null : (assignment?.no_project ?? false)
  const finalActivity = setActivity ? activityVal : currentActivity
  // why(invariant): an activity-only edit never records the project the rows already carry as the person's own choice, which would outrank the repository's claim.
  const chosenProject = setProject ? projectVal : (assignment?.project_id ?? null)
  if (chosenProject === null && finalActivity === null && !finalNoProject) {
    await tx.execute(sql`
      DELETE FROM session_assignment
      WHERE claude_session_id = ${conversationId} AND teammate_id = ${teammateId}::uuid
    `)
  } else {
    await tx.execute(sql`
      INSERT INTO session_assignment (claude_session_id, teammate_id, project_id, activity, no_project, source)
      VALUES (${conversationId}, ${teammateId}::uuid, ${chosenProject}::uuid, ${finalActivity}, ${finalNoProject}, 'manual')
      ON CONFLICT (claude_session_id, teammate_id) DO UPDATE SET
        project_id = ${chosenProject}::uuid, activity = ${finalActivity}, no_project = ${finalNoProject},
        source = 'manual', created_at = now(), dismissed_at = NULL, dismissed_cost_usd = NULL
    `)
  }

  if (projCode === null && finalProject !== null) {
    const [kept] = await tx.execute<{ code: string | null }>(sql`
      SELECT code FROM project WHERE id = ${finalProject}::uuid
    `)
    projCode = kept?.code ?? null
  }
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)
  await recordAuditEvent(tx, {
    eventType: 'session-tagged',
    actorTeammateId: teammateId,
    actorSystem: opts.actorSystem,
    subjectKind: 'session',
    subjectId: isUuid ? conversationId : null,
    payload: {
      claude_session_id: conversationId,
      project_id: finalProject,
      project_code: projCode,
      previous_project_id: currentProject,
      activity: finalActivity,
      ...(finalNoProject ? { not_on_a_project: true } : {}),
      ...(keptOnEnded ? { kept_on_ended: keptOnEnded } : {}),
      ...(opts.clientId ? { client_id: opts.clientId } : {}),
    },
  })

  return {
    assigned: true,
    session_id: conversationId,
    project_id: finalProject,
    project_code: projCode,
    activity: finalActivity,
    attribution: 'updated',
    kept_on_ended: keptOnEnded,
  }
}

// why(invariant): amounts are the stored decimal text, not floats, so a confirmation compares what the database holds.
export type MoveSource = {
  project_id: string | null
  display_name: string | null
  usd: string
  credits: string
  // why(invariant): some of this source's usage has no price, so it moves whatever its amount reads and the amount is a floor.
  unpriced?: boolean
}

export interface SessionMovePreview {
  to: { id: string; display_name: string } | null
  sources: MoveSource[]
  moves_off_budget: boolean
}

export async function previewSessionMove(
  tx: Tx,
  teammateId: string,
  sessionId: string,
  toProjectId: string | null,
): Promise<SessionMovePreview> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)
  // why(invariant): a Microsoft 365 session is looked for first and locked FOR UPDATE, the order and the lock the real tag uses, so the preview and the write see one session and one amount.
  const m365 = isUuid
    ? [
        ...(await tx.execute<{ day: string; credits: string; project_id: string | null; basis: string | null; display_name: string | null; own_ended: string | null; ladder_ended: string | null }>(sql`
          SELECT s.day::text AS day, s.credits::text AS credits, s.project_id::text AS project_id, s.project_basis AS basis, fp.display_name,
                 (SELECT px.code FROM project px WHERE px.id = s.project_id AND ${endedProjectExpr('px')}) AS own_ended,
                 CASE WHEN ${onLadderSql(sql`s.project_id`, sql`s.project_basis`)}
                      THEN ${ladderEndedProjectSql(sql`s.teammate_id`, sql`${M365_TOOL}::text`, sql`s.day`)} END AS ladder_ended
            FROM m365_session s
            LEFT JOIN project fp ON fp.id = s.project_id
           WHERE s.id = ${sessionId}::uuid AND s.teammate_id = ${teammateId}::uuid
             AND ${m365SessionUsableSql(sql`s`)}
             FOR UPDATE OF s`)),
      ][0]
    : undefined
  if (!m365) {
    const [owned] = await tx.execute<{ n: string }>(sql`
      SELECT COUNT(*)::text AS n
      FROM attribution_record
      WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid
    `)
    if (Number(owned?.n ?? 0) === 0) {
      throw createError({ statusCode: 403, statusMessage: 'Session does not belong to you, or is not recorded yet' })
    }
  }

  let frozenCells: SessionCell[] = []
  let movableCells: SessionCell[]
  if (m365) {
    const endedCode = m365.own_ended ?? m365.ladder_ended
    if (endedCode !== null) throw frozenOnEndedError('session', endedCode)
    movableCells = [{ tool: M365_TOOL, day: m365.day, open_rows: 1, ladder_rows: 0, ended_code: null }]
  } else {
    const cells = await sessionTagCells(tx, teammateId, sessionId)
    frozenCells = cells.frozen
    movableCells = cells.movable
    if (frozenCells.length > 0 && movableCells.length === 0) {
      throw frozenOnEndedError('session', frozenCells.map((c) => c.ended_code as string).sort()[0]!)
    }
  }

  // why(security): the membership gate runs first, as in the write, so an unknown and an unrelated project id read the same. "No project" has no gate, as in the write.
  let to: SessionMovePreview['to'] = null
  if (toProjectId !== null) {
    await assertMayTagTo(tx, teammateId, toProjectId, movableCells.map((c) => ({ tool: c.tool, day: c.day })), m365 ? 'usage' : 'sessions')
    const [target] = await tx.execute<{ id: string; display_name: string; ended: boolean }>(sql`
      SELECT id::text AS id, display_name, ${endedProjectExpr('project')} AS ended FROM project WHERE id = ${toProjectId}::uuid LIMIT 1`)
    if (!target) throw createError({ statusCode: 404, statusMessage: 'Budget not found' })
    if (target.ended) throw createError({ statusCode: 409, statusMessage: 'Budget has ended' })
    to = { id: target.id, display_name: target.display_name }
  }

  const cells = m365
    ? sql`SELECT ${M365_TOOL}::text AS tool, ${m365.day}::date AS day, ${m365.project_id}::uuid AS project_id,
                 ${m365.basis}::text AS basis, 0::numeric AS usd, ${m365.credits}::numeric AS credits, FALSE AS unpriced`
    : sql`SELECT ar.tool AS tool, (ar.ts_event AT TIME ZONE 'UTC')::date AS day, ar.project_id AS project_id,
                 ar.project_basis AS basis, SUM(ar.cost_usd) AS usd, 0::numeric AS credits,
                 bool_or(${codexMissingRate} IS TRUE OR (ar.cost_usd = 0 AND ar.tokens > 0 AND ar.tool IN (${sessionPriceMayBeMissingSql()}) AND ar.tool NOT IN (${rateCardToolsSql()}))) AS unpriced
            FROM attribution_record ar
           WHERE ar.claude_session_id = ${sessionId} AND ar.teammate_id = ${teammateId}::uuid
             AND NOT EXISTS (
               SELECT 1 FROM project px
                WHERE px.id = ar.project_id AND ${endedProjectExpr('px')}
             )
             ${notFrozenCellsSql(frozenCells)}
           GROUP BY 1, 2, 3, 4`
  const rows = [...(await tx.execute<MoveSource>(moveSourcesSql(teammateId, cells, toProjectId)))]
  const sources = rows.map(({ unpriced, ...source }): MoveSource => (unpriced ? { ...source, unpriced } : source))
  return { to, sources, moves_off_budget: sources.some((s) => s.project_id !== null) }
}

// why(invariant): spend with no project of its own already counts towards the budgets its dated shares name (the resolution the reports use), so each share is its own source and only the unplaced remainder is unallocated; shares already on the target do not move. Amounts stay unrounded so the signed re-check is exact.
function moveSourcesSql(teammateId: string, cells: SQL, toProjectId: string | null): SQL {
  const teammate = sql`${teammateId}::uuid`
  const onLadder = onLadderSql(sql`c.project_id`, sql`c.basis`)
  const unplaced = unplacedMoneyShareSql(teammate, sql`c.tool`, sql`c.day`, sql`c.basis`)
  return sql`
    WITH cells AS (${cells}),
    parts AS (
      SELECT c.project_id, c.usd, c.credits, c.unpriced FROM cells c WHERE c.project_id IS NOT NULL
      UNION ALL
      SELECT NULL::uuid, c.usd, c.credits, c.unpriced FROM cells c
       WHERE c.project_id IS NULL AND c.basis IS NOT DISTINCT FROM 'person-none'
      UNION ALL
      SELECT sh.project_id, c.usd * sh.pct / 100, c.credits * sh.pct / 100, c.unpriced
        FROM cells c
       CROSS JOIN LATERAL ${ladderSharesSql(teammate, sql`c.tool`, sql`c.day`)} sh
       WHERE ${onLadder} AND sh.live
      UNION ALL
      SELECT NULL::uuid, c.usd * ${unplaced}, c.credits * ${unplaced}, c.unpriced AND ${unplaced} <> 0
        FROM cells c
       WHERE ${onLadder}
    )
    SELECT pt.project_id::text AS project_id, fp.display_name,
           SUM(pt.usd)::text AS usd, SUM(pt.credits)::text AS credits, bool_or(pt.unpriced) AS unpriced
      FROM parts pt
      LEFT JOIN project fp ON fp.id = pt.project_id
     WHERE pt.project_id IS DISTINCT FROM ${toProjectId}::uuid
     GROUP BY pt.project_id, fp.display_name
    HAVING SUM(pt.usd) <> 0 OR SUM(pt.credits) <> 0 OR bool_or(pt.unpriced)
     ORDER BY SUM(pt.usd) DESC, SUM(pt.credits) DESC, pt.project_id NULLS LAST`
}
