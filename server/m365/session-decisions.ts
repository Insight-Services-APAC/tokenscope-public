import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { ladderEndedProjectSql, onLadderSql } from '../usage/ladder'
import { rebuildSpanWhereAssigned } from '../usage/own-choice'
import { M365_TOOL } from './people'
import { m365SessionCostSql, m365SessionUsableSql } from './sessions'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const idList = (ids: readonly string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )

const ON_LADDER = onLadderSql(sql`s.project_id`, sql`s.project_basis`)
const LADDER_ENDED = ladderEndedProjectSql(sql`s.teammate_id`, sql`${M365_TOOL}::text`, sql`s.day`)

export async function lockM365Sessions(tx: Tx, teammateId: string, ids: readonly string[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>()
  if (ids.length === 0) return out
  const rows = await tx.execute<{ id: string; decided: boolean }>(sql`
    SELECT s.id::text AS id, (s.project_id IS NOT NULL OR s.activity IS NOT NULL) AS decided
      FROM m365_session s
     WHERE s.teammate_id = ${teammateId}::uuid AND s.id IN (${idList(ids)})
       AND ${m365SessionUsableSql(sql`s`)}
     ORDER BY s.id
     FOR UPDATE OF s`)
  for (const r of rows) out.set(r.id, r.decided)
  return out
}

export async function m365SessionsOnEnded(tx: Tx, teammateId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT s.id::text AS id
      FROM m365_session s
     WHERE s.teammate_id = ${teammateId}::uuid AND s.id IN (${idList(ids)})
       AND ${ON_LADDER} AND ${LADDER_ENDED} IS NOT NULL`)
  return [...rows].map((r) => r.id)
}

async function daysOf(tx: Tx, teammateId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await tx.execute<{ day: string }>(sql`
    SELECT DISTINCT s.day::text AS day FROM m365_session s
     WHERE s.teammate_id = ${teammateId}::uuid AND s.id IN (${idList(ids)})`)
  return [...rows].map((r) => r.day)
}

export async function dismissM365Sessions(tx: Tx, teammateId: string, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0
  const changed = await tx.execute<{ id: string }>(sql`
    UPDATE m365_session s
       SET dismissed_at = now(),
           dismissed_credits = s.credits,
           dismissed_cost_usd = ${m365SessionCostSql(sql`s`)},
           project_basis = 'person-none',
           updated_at = now()
     WHERE s.teammate_id = ${teammateId}::uuid AND s.id IN (${idList(ids)})
       AND s.project_id IS NULL AND s.activity IS NULL
    RETURNING s.id::text AS id`)
  await rebuildSpanWhereAssigned(tx, teammateId, await daysOf(tx, teammateId, [...changed].map((r) => r.id)))
  return [...changed].length
}

export async function restoreM365Sessions(tx: Tx, teammateId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const restored = [
    ...(await tx.execute<{ id: string }>(sql`
      UPDATE m365_session s
         SET dismissed_at = NULL, dismissed_credits = NULL, dismissed_cost_usd = NULL,
             project_basis = CASE
               WHEN s.project_id IS NULL AND s.project_basis = 'person-none' AND ${LADDER_ENDED} IS NULL THEN NULL
               ELSE s.project_basis END,
             updated_at = now()
       WHERE s.teammate_id = ${teammateId}::uuid AND s.id IN (${idList(ids)})
         AND s.dismissed_at IS NOT NULL
      RETURNING s.id::text AS id`)),
  ].map((r) => r.id)
  await rebuildSpanWhereAssigned(tx, teammateId, await daysOf(tx, teammateId, restored))
  return restored
}
