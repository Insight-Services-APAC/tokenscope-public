import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { recordAuditEvent } from '../db/audit'
import {
  GOV_RECONCILIATION_GAP_THRESHOLD,
  resolveGovernanceSetting,
} from '../utils/governance-settings'

export interface ReconcileResult {
  teammatesScanned: number
  overAttributionsFlagged: number
}

export async function runReconciliation(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date },
): Promise<ReconcileResult> {
  const now = opts?.now ?? new Date()
  const runStarted = await startRun(db)
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const gapThreshold = await resolveGovernanceSetting(db, GOV_RECONCILIATION_GAP_THRESHOLD)

  const rows = await db.execute<{
    teammate_id: string
    actual_cost: string
    otel_cost: string
  }>(
    sql`
      WITH anthropic AS (
        SELECT teammate_id, COALESCE(SUM(cost_usd), 0)::text AS cost
        FROM actual_spend
        WHERE date >= ${monthStart.toISOString().slice(0, 10)}::date
          -- why(provider): match exact source forms only; a bare prefix LIKE would also match an unrelated anthropic-analytics-api-<x> source
          AND (source = 'anthropic-analytics-api' OR source LIKE 'anthropic-analytics-api:%')
        GROUP BY teammate_id
      ),
      otel AS (
        SELECT teammate_id, COALESCE(SUM(cost_usd), 0)::text AS cost
        FROM attribution_record
        WHERE ts_event >= ${monthStart.toISOString()}::timestamptz
          AND cost_basis <> 'telemetry-only'
        GROUP BY teammate_id
      )
      SELECT
        a.teammate_id::text AS teammate_id,
        a.cost AS actual_cost,
        COALESCE(o.cost, '0') AS otel_cost
      FROM anthropic a
      JOIN teammate t ON t.id = a.teammate_id AND t.signed_in_at IS NOT NULL
      LEFT JOIN otel o ON o.teammate_id = a.teammate_id
    `,
  )

  let overFlagged = 0
  for (const r of rows) {
    const actual = Number(r.actual_cost)
    const otel = Number(r.otel_cost)
    if (actual <= 0) continue
    const gap = (actual - otel) / actual

    if (gap <= -gapThreshold) {
      const overPct = -gap
      const month = monthStart.toISOString().slice(0, 7)
      const reported = await reportCondition(
        db,
        'over-attribution',
        { key: `teammate-month:${r.teammate_id}:${month}`, teammateId: r.teammate_id },
        {
          line: `Your recorded usage is ${(overPct * 100).toFixed(0)}% above what Anthropic reports for you this month`,
          anthropic_actual_usd: actual,
          otel_attributed_usd: otel,
          over_pct: overPct,
          note: 'Your recorded sessions add up to more than Anthropic reports for you this month. A session may be recorded under you that is not yours, or counted twice; check Recent sessions on My usage.',
          href: '/usage',
        },
      )
      if (reported.opened) {
        await recordAuditEvent(db, {
          eventType: 'over-attribution-flagged',
          actorSystem: 'reconciliation',
          subjectKind: 'teammate',
          subjectId: r.teammate_id,
          payload: { anthropic_actual_usd: actual, otel_attributed_usd: otel, over_pct: overPct, month },
        })
        overFlagged += 1
      }
    }
  }

  await clearUnseen(db, 'over-attribution', runStarted)

  return { teammatesScanned: rows.length, overAttributionsFlagged: overFlagged }
}
