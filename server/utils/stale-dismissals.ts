import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { sessionTagXactLock } from '../db/advisory-lock'
import { unallocatedConversationSpendExpr } from '../db/conversation-key'
import { ladderEndedProjectSql } from '../usage/ladder'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from '../usage/provider-retention'
import { rebuildSpanWhereAssigned, releaseDaysToLadder, releaseSessionsToLadder } from '../usage/own-choice'
import { requestPersonRefresh } from '../usage/rollup-rebuild'
import { M365_TOOL } from '../m365/people'
import { m365SessionCostSql, m365SessionUsableSql } from '../m365/sessions'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const DISMISSAL_STALE_GROWTH_USD = 1.0

export const DISMISSAL_STALE_GROWTH_CREDITS = 100

export interface StaleDismissalSweep {
  sessions: number
  unaccounted: number
  m365Sessions?: number
  missingSnapshots: number
}

interface SweptRow extends Record<string, unknown> {
  id: string
  teammate_id: string
  key: string
  snapshot: string | null
  current: string
}

export async function sweepStaleDismissals(db: Db): Promise<StaleDismissalSweep> {
  return await db.transaction(async (tx) => sweepInTx(tx as unknown as Db))
}

const conversationSpendExpr = unallocatedConversationSpendExpr(
  sql.raw('sa.claude_session_id'),
  sql.raw('sa.teammate_id'),
)

const SWEEP_LOCK_TIMEOUT = '15s'

// why(invariant): the sweep leaves a dismissal alone when any of its days is below the provider archive floor, because returning it to the queue would change how an archived day resolves.
const archivedSession = sql`EXISTS (
         SELECT 1 FROM attribution_record ar
          WHERE ar.teammate_id = sa.teammate_id
            AND (ar.claude_session_id = sa.claude_session_id
                 OR (ar.claude_session_id IS NULL AND ar.instance_id::text = sa.claude_session_id))
            AND ar.ts_event < (${PROVIDER_ARCHIVE_FLOOR_SQL})::timestamp AT TIME ZONE 'UTC')`

const sessionIsStale = sql`sa.dismissed_at IS NOT NULL
       AND ${conversationSpendExpr} > COALESCE(sa.dismissed_cost_usd, 0) + ${DISMISSAL_STALE_GROWTH_USD}
       AND NOT ${archivedSession}`

async function sweepInTx(db: Db): Promise<StaleDismissalSweep> {
  await db.execute(sql`SELECT 1 FROM provider_usage_archive_state WHERE id = 'singleton' FOR SHARE`)
  const candidates = [
    ...(await db.execute<{ id: string; key: string; teammate_id: string }>(sql`
      SELECT sa.id::text AS id, sa.claude_session_id AS key, sa.teammate_id::text AS teammate_id
        FROM session_assignment sa
       WHERE ${sessionIsStale}`)),
  ]
  if (candidates.length > 0) {
    const ordered = [...candidates].sort((a, b) =>
      a.key === b.key ? (a.teammate_id < b.teammate_id ? -1 : 1) : a.key < b.key ? -1 : 1,
    )
    await db.execute(sql`SELECT set_config('lock_timeout', ${SWEEP_LOCK_TIMEOUT}, true)`)
    for (const c of ordered) await db.execute(sessionTagXactLock(c.key, c.teammate_id))
    await db.execute(sql`SET LOCAL lock_timeout TO DEFAULT`)
  }

  const unaccounted = await db.execute<SweptRow>(sql`
    UPDATE unaccounted_usage uu
       SET dismissed_at = NULL, dismissed_cost_usd = NULL
     WHERE uu.dismissed_at IS NOT NULL
       AND uu.day >= ${PROVIDER_ARCHIVE_FLOOR_SQL}
       AND uu.cost_usd > COALESCE(uu.dismissed_cost_usd, 0) + ${DISMISSAL_STALE_GROWTH_USD}
    RETURNING uu.id::text AS id,
              uu.teammate_id::text AS teammate_id,
              uu.day::text AS key,
              uu.dismissed_cost_usd::text AS snapshot,
              uu.cost_usd::text AS current
  `)

  const sessions =
    candidates.length === 0
      ? []
      : await db.execute<SweptRow>(sql`
    DELETE FROM session_assignment sa
     WHERE sa.id IN (${sql.join(
       candidates.map((c) => sql`${c.id}::uuid`),
       sql`, `,
     )})
       AND ${sessionIsStale}
    RETURNING sa.id::text AS id,
              sa.teammate_id::text AS teammate_id,
              sa.claude_session_id AS key,
              sa.dismissed_cost_usd::text AS snapshot,
              ${conversationSpendExpr}::text AS current
  `)

  const m365Cost = m365SessionCostSql(sql`s`)
  const m365Rows = await db.execute<SweptRow>(sql`
    WITH stale AS (
      SELECT s.id, s.dismissed_cost_usd AS snap, ${m365Cost} AS cur
        FROM m365_session s
       WHERE s.dismissed_at IS NOT NULL
         AND s.day >= ${PROVIDER_ARCHIVE_FLOOR_SQL}
         AND ${m365SessionUsableSql(sql`s`)}
         AND (${m365Cost} > COALESCE(s.dismissed_cost_usd, 0) + ${DISMISSAL_STALE_GROWTH_USD}
              OR (public.m365_credit_usd(s.day) IS NULL
                  AND s.credits > COALESCE(s.dismissed_credits, 0) + ${DISMISSAL_STALE_GROWTH_CREDITS}))
       ORDER BY s.id
         FOR UPDATE OF s
    )
    UPDATE m365_session s
       SET dismissed_at = NULL, dismissed_credits = NULL, dismissed_cost_usd = NULL,
           project_basis = CASE
             WHEN s.project_id IS NULL AND s.project_basis = 'person-none'
                  AND ${ladderEndedProjectSql(sql`s.teammate_id`, sql`${M365_TOOL}::text`, sql`s.day`)} IS NULL THEN NULL
             ELSE s.project_basis END,
           updated_at = now()
      FROM stale
     WHERE s.id = stale.id
    RETURNING s.id::text AS id, s.teammate_id::text AS teammate_id, s.day::text AS key,
              stale.snap::text AS snapshot, stale.cur::text AS current
  `)

  const swept = [
    ...[...sessions].map((r) => ({ ...r, kind: 'session' as const })),
    ...[...unaccounted].map((r) => ({ ...r, kind: 'day' as const })),
    ...[...m365Rows].map((r) => ({ ...r, kind: 'm365-session' as const })),
  ]

  const byPerson = new Map<string, { days: string[]; sessions: string[]; m365Days: string[] }>()
  for (const row of swept) {
    const mine = byPerson.get(row.teammate_id) ?? { days: [], sessions: [], m365Days: [] }
    if (row.kind === 'day') mine.days.push(row.id)
    else if (row.kind === 'm365-session') mine.m365Days.push(row.key)
    else mine.sessions.push(row.key)
    byPerson.set(row.teammate_id, mine)
  }
  for (const [teammateId, mine] of byPerson) {
    await releaseDaysToLadder(db, teammateId, mine.days)
    await releaseSessionsToLadder(db, teammateId, mine.sessions)
    await rebuildSpanWhereAssigned(db, teammateId, mine.m365Days)
  }
  // why(invariant): the rows released above carry this transaction's start as their write time, and lock waits and per-person work can hold it open past the rollup gate's margin; the refresh commits with them so the gate stays closed until the worker has seen them.
  await requestPersonRefresh(db, [...byPerson.keys()])
  for (const row of swept) {
    await recordAuditEvent(db, {
      eventType: 'worklist-dismissal-superseded',
      actorTeammateId: row.teammate_id,
      actorSystem: 'worker:stale-dismissals',
      subjectKind: row.kind === 'session' ? 'session' : row.kind === 'm365-session' ? 'm365-session' : 'unaccounted-usage',
      subjectId: row.kind === 'session' ? null : row.id,
      payload: {
        kind: row.kind,
        key: row.key,
        dismissed_cost_usd: row.snapshot,
        current_cost_usd: row.current,
        threshold_usd: DISMISSAL_STALE_GROWTH_USD,
        reason: 'spend outgrew the dismissal; item returned to the needs-tagging queue',
      },
    })
  }

  return {
    sessions: [...sessions].length,
    unaccounted: [...unaccounted].length,
    ...(m365Rows.length > 0 ? { m365Sessions: m365Rows.length } : {}),
    missingSnapshots: swept.filter((r) => r.snapshot === null).length,
  }
}
