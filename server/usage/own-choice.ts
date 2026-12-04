import { createError } from 'h3'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { PROJECT_NAME_MAX, cleanDisplayText } from '../../shared/schemas/display-text'
import { activeProjectPredicate, endedProjectExpr } from '../db/project-predicates'
import { ladderEndedProjectSql, onLadderSql } from './ladder'
import { requestRollupRebuild } from './rollup-rebuild'
import { m365RowVisibleSql } from '../m365/people'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface UsageCell {
  tool: string
  day: string
}

const FROZEN_TYPE = 'https://tokenscope.example.com/errors/on-ended-project'
export function frozenOnEndedError(what: 'session' | 'day', projectCode: string) {
  const subject = what === 'session' ? "This session's usage" : "This day's usage"
  return createError({
    statusCode: 409,
    statusMessage: 'On a budget that has ended',
    data: {
      type: FROZEN_TYPE,
      title: 'On a budget that has ended',
      status: 409,
      detail: `${subject} counts towards '${projectCode}', which has ended. Usage on an ended budget stays there, so nothing was changed.`,
      project_code: projectCode,
    },
  })
}

export function isFrozenOnEndedError(err: unknown): boolean {
  const data = (err as { data?: { type?: unknown } } | null)?.data
  return data?.type === FROZEN_TYPE
}

function notAMember(noun: 'sessions' | 'usage') {
  return createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/not-a-member',
      title: 'Not a member of this budget',
      status: 403,
      detail: `You can only assign ${noun} to budgets you are a member of.`,
    },
  })
}

const UNCOVERED_SHOWN = 5

function coveringSharesSql(teammateId: string, onShare: SQL): SQL {
  return sql`usage_assignment a
          JOIN usage_assignment_share s ON s.assignment_id = a.id AND ${onShare}
          JOIN usage_assignment_member m ON m.assignment_id = a.id AND m.teammate_id = ${teammateId}::uuid
         WHERE a.status = 'active'
           AND usage_placing()
           AND NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                            WHERE l.assignment_id = a.id AND l.teammate_id = ${teammateId}::uuid)`
}

function cellsSql(cells: readonly UsageCell[]): SQL {
  return sql`unnest(${sql.param(cells.map((c) => c.tool))}::text[],
                    ${sql.param(cells.map((c) => c.day))}::text[]) AS c(tool, day)`
}

function cellNotCoveredSql(teammateId: string, project: SQL): SQL {
  return sql`NOT (usage_person_assigned_days(${teammateId}::uuid, ${project}, c.tool) @> c.day::date)`
}

// why(security): membership first and nothing about the project is read: an unknown project id and one the person has no part in meet the identical 403
export async function assertMayTagTo(
  tx: Tx,
  teammateId: string,
  projectId: string,
  cells: readonly UsageCell[],
  noun: 'sessions' | 'usage',
): Promise<void> {
  const member = await tx.execute(sql`
    SELECT 1 FROM project_assignment
     WHERE project_id = ${projectId}::uuid AND teammate_id = ${teammateId}::uuid AND effective @> now()
     LIMIT 1`)
  if ([...member].length > 0) return

  const [covered] = [
    ...(await tx.execute<{ some: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1
          FROM ${coveringSharesSql(teammateId, sql`s.project_id = ${projectId}::uuid`)}) AS some`)),
  ]
  if (covered?.some !== true) throw notAMember(noun)
  if (cells.length === 0) return

  const uncovered = [
    ...(await tx.execute<{ tool: string; day: string }>(sql`
      SELECT c.tool, c.day
        FROM ${cellsSql(cells)}
       WHERE ${cellNotCoveredSql(teammateId, sql`${projectId}::uuid`)}
       ORDER BY c.day, c.tool`)),
  ]
  if (uncovered.length === 0) return
  const shown = uncovered
    .slice(0, UNCOVERED_SHOWN)
    .map((c) => `${c.day} (${c.tool})`)
    .join(', ')
  const more = uncovered.length > UNCOVERED_SHOWN ? ` and ${uncovered.length - UNCOVERED_SHOWN} more` : ''
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/not-covered',
      title: 'Not covered on these days',
      status: 403,
      detail:
        `You are not a member of this budget. An assignment lets you tag ${noun} to it only on the days and tools ` +
        `it covers you. Not covered: ${shown}${more}. Nothing was changed.`,
      uncovered: uncovered.slice(0, UNCOVERED_SHOWN),
      uncovered_count: uncovered.length,
    },
  })
}

export interface AssignedTagProject extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  type: string
}

export async function assignedTagProjects(
  tx: Tx,
  teammateId: string,
  cells: readonly UsageCell[],
): Promise<AssignedTagProject[]> {
  const everyCellCovered =
    cells.length === 0
      ? sql`TRUE`
      : sql`NOT EXISTS (SELECT 1 FROM ${cellsSql(cells)} WHERE ${cellNotCoveredSql(teammateId, sql`p.id`)})`
  const rows = await tx.execute<AssignedTagProject>(sql`
    SELECT p.id::text AS id, p.code, p.display_name, p.type
      FROM project p
     WHERE p.id IN (SELECT s.project_id FROM ${coveringSharesSql(teammateId, sql`TRUE`)})
       AND ${activeProjectPredicate('p')}
       AND NOT EXISTS (SELECT 1 FROM project_assignment pa
                        WHERE pa.project_id = p.id AND pa.teammate_id = ${teammateId}::uuid
                          AND pa.effective @> now())
       AND ${everyCellCovered}
     ORDER BY p.code`)
  // why(security): the project name reaches the person's agent too, so it is bounded on the way out
  return [...rows].map((r) => ({ ...r, display_name: cleanDisplayText(r.display_name, PROJECT_NAME_MAX) }))
}

const AR_DAY = sql`(ar.ts_event AT TIME ZONE 'UTC')::date`

function sessionRows(teammateId: string, keys: readonly string[]): SQL {
  const list = sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  )
  return sql`ar.teammate_id = ${teammateId}::uuid
       AND (ar.claude_session_id IN (${list})
            OR (ar.claude_session_id IS NULL AND ar.instance_id::text IN (${list})))`
}

const AR_ON_LADDER = onLadderSql(sql`ar.project_id`, sql`ar.project_basis`)
const AR_LADDER_ENDED = ladderEndedProjectSql(sql`ar.teammate_id`, sql`ar.tool`, AR_DAY)

function coveredByAssignmentSql(teammateId: string, first: SQL, last: SQL): SQL {
  return sql`EXISTS (
      SELECT 1 FROM usage_effective ef
       WHERE ef.teammate_id = ${teammateId}::uuid
         AND ef.period && daterange(${first}, ${last}, '[]')
         AND ef.shares @> '[{"b": "assigned"}]'::jsonb)`
}

export interface SessionCell extends Record<string, unknown> {
  tool: string
  day: string
  open_rows: number
  ladder_rows: number
  ended_code: string | null
}

export async function sessionTagCells(
  tx: Tx,
  teammateId: string,
  conversationId: string,
): Promise<{ frozen: SessionCell[]; movable: SessionCell[] }> {
  const cells = [
    ...(await tx.execute<SessionCell>(sql`
      SELECT c.tool, c.day::text AS day, c.open_rows, c.ladder_rows,
             CASE WHEN c.ladder_rows > 0
                  THEN ${ladderEndedProjectSql(sql`${teammateId}::uuid`, sql`c.tool`, sql`c.day`)}
             END AS ended_code
        FROM (
          SELECT ar.tool, (ar.ts_event AT TIME ZONE 'UTC')::date AS day,
                 (COUNT(*) FILTER (WHERE NOT EXISTS (
                    SELECT 1 FROM project px WHERE px.id = ar.project_id AND ${endedProjectExpr('px')})))::int AS open_rows,
                 (COUNT(*) FILTER (WHERE ${AR_ON_LADDER}))::int AS ladder_rows
            FROM attribution_record ar
           WHERE ar.claude_session_id = ${conversationId} AND ar.teammate_id = ${teammateId}::uuid
           GROUP BY 1, 2
        ) c`)),
  ]
  return {
    frozen: cells.filter((c) => c.ended_code !== null),
    movable: cells.filter((c) => c.open_rows - (c.ended_code !== null ? c.ladder_rows : 0) > 0),
  }
}

const OWN_ANSWER_REASON = 'own answer on days an assignment covers'

export async function rebuildSpanWhereAssigned(tx: Tx, teammateId: string, days: readonly string[]): Promise<void> {
  if (days.length === 0) return
  const sorted = [...days].sort()
  const first = sql`${sorted[0]!}::date`
  const last = sql`${sorted[sorted.length - 1]!}::date`
  await tx.execute(sql`
    SELECT request_rollup_rebuild(${`own-answer:${teammateId}`}, ARRAY[${teammateId}::uuid],
                                  ${first}, ${last}, NULL, ${OWN_ANSWER_REASON})
     WHERE ${coveredByAssignmentSql(teammateId, first, last)}`)
}

async function rebuildSessionsWhereAssigned(tx: Tx, teammateId: string, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return
  await tx.execute(sql`
    SELECT request_rollup_rebuild(${`own-answer:${teammateId}`}, ARRAY[${teammateId}::uuid],
                                  x.first_day, x.last_day, NULL, ${OWN_ANSWER_REASON})
      FROM (SELECT MIN(${AR_DAY}) AS first_day, MAX(${AR_DAY}) AS last_day
              FROM attribution_record ar
             WHERE ${sessionRows(teammateId, keys)}) x
     WHERE x.first_day IS NOT NULL
       AND ${coveredByAssignmentSql(teammateId, sql`x.first_day`, sql`x.last_day`)}`)
}

export async function markSessionsNotOnProject(tx: Tx, teammateId: string, keys: readonly string[]): Promise<number> {
  if (keys.length === 0) return 0
  const [kept] = [
    ...(await tx.execute<{ n: number }>(sql`
      SELECT COUNT(DISTINCT COALESCE(ar.claude_session_id, ar.instance_id::text))::int AS n
        FROM attribution_record ar
       WHERE ${sessionRows(teammateId, keys)}
         AND ${AR_ON_LADDER}
         AND ${AR_LADDER_ENDED} IS NOT NULL`)),
  ]
  await tx.execute(sql`
    UPDATE attribution_record ar
       SET project_basis = 'person-none', ts_recorded = now()
     WHERE ${sessionRows(teammateId, keys)}
       AND ${AR_ON_LADDER}
       AND ${AR_LADDER_ENDED} IS NULL`)
  await rebuildSessionsWhereAssigned(tx, teammateId, keys)
  return kept?.n ?? 0
}

export async function sessionsWhollyOnEnded(tx: Tx, teammateId: string, keys: readonly string[]): Promise<string[]> {
  if (keys.length === 0) return []
  const rows = await tx.execute<{ k: string }>(sql`
    SELECT COALESCE(ar.claude_session_id, ar.instance_id::text) AS k
      FROM attribution_record ar
     WHERE ${sessionRows(teammateId, keys)}
       AND ${AR_ON_LADDER}
     GROUP BY 1
    HAVING bool_and(${AR_LADDER_ENDED} IS NOT NULL)`)
  return [...rows].map((r) => r.k)
}

export async function releaseSessionsToLadder(tx: Tx, teammateId: string, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return
  await tx.execute(sql`
    UPDATE attribution_record ar
       SET project_basis = NULL, ts_recorded = now()
     WHERE ${sessionRows(teammateId, keys)}
       AND ar.project_id IS NULL
       AND ar.project_basis = 'person-none'
       AND ${AR_LADDER_ENDED} IS NULL`)
  await rebuildSessionsWhereAssigned(tx, teammateId, keys)
}

const UU_ON_LADDER = onLadderSql(sql`uu.project_id`, sql`uu.project_basis`)
const UU_LADDER_ENDED = ladderEndedProjectSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`)

function dayRows(teammateId: string, ids: readonly string[]): SQL {
  return sql`uu.teammate_id = ${teammateId}::uuid AND ${m365RowVisibleSql(sql`uu.tool`)} AND uu.id IN (${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`
}

async function rebuildDays(tx: Tx, teammateId: string, days: readonly string[], reason: string): Promise<void> {
  if (days.length === 0) return
  const sorted = [...days].sort()
  await requestRollupRebuild(tx, {
    dedupeKey: `own-answer:${teammateId}`,
    people: [teammateId],
    firstDay: sorted[0]!,
    lastDay: sorted[sorted.length - 1]!,
    tool: null,
    reason,
  })
}

export async function markDaysNotOnProject(tx: Tx, teammateId: string, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0
  const [kept] = [
    ...(await tx.execute<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n
        FROM unaccounted_usage uu
       WHERE ${dayRows(teammateId, ids)} AND ${UU_ON_LADDER} AND ${UU_LADDER_ENDED} IS NOT NULL`)),
  ]
  const changed = [
    ...(await tx.execute<{ day: string }>(sql`
      UPDATE unaccounted_usage uu
         SET project_basis = 'person-none'
       WHERE ${dayRows(teammateId, ids)} AND ${UU_ON_LADDER} AND ${UU_LADDER_ENDED} IS NULL
      RETURNING uu.day::text AS day`)),
  ]
  await rebuildDays(
    tx,
    teammateId,
    changed.map((r) => r.day),
    'the person said this usage is not on a project',
  )
  return kept?.n ?? 0
}

export async function daysOnEnded(tx: Tx, teammateId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT uu.id::text AS id
      FROM unaccounted_usage uu
     WHERE ${dayRows(teammateId, ids)} AND ${UU_ON_LADDER} AND ${UU_LADDER_ENDED} IS NOT NULL`)
  return [...rows].map((r) => r.id)
}

export async function releaseDaysToLadder(tx: Tx, teammateId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  const changed = [
    ...(await tx.execute<{ day: string }>(sql`
      UPDATE unaccounted_usage uu
         SET project_basis = NULL
       WHERE ${dayRows(teammateId, ids)}
         AND uu.project_id IS NULL
         AND uu.project_basis = 'person-none'
         AND ${UU_LADDER_ENDED} IS NULL
      RETURNING uu.day::text AS day`)),
  ]
  await rebuildDays(
    tx,
    teammateId,
    changed.map((r) => r.day),
    'usage handed back to the ladder',
  )
}
