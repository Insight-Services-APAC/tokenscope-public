import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { recordAuditEvent } from '../db/audit'

export interface ReconciliationGapResult {
  teammatesScanned: number
  gapsAlerted: number
  skippedExisting: number
}

function gapPctThreshold(): number {
  const raw = Number(process.env.NUXT_RECONCILIATION_GAP_PCT)
  return Number.isFinite(raw) && raw > 0 ? raw : 0.2
}
function gapUsdThreshold(): number {
  const raw = Number(process.env.NUXT_RECONCILIATION_GAP_USD)
  return Number.isFinite(raw) && raw >= 0 ? raw : 50
}

export async function runReconciliationGap(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date; gapPct?: number; gapUsd?: number },
): Promise<ReconciliationGapResult> {
  const now = opts?.now ?? new Date()
  const runStarted = await startRun(db)
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const pctBar = opts?.gapPct ?? gapPctThreshold()
  const usdBar = opts?.gapUsd ?? gapUsdThreshold()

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
          AND (source = 'anthropic-analytics-api' OR source LIKE 'anthropic-analytics-api:%')
        GROUP BY teammate_id
      ),
      otel AS (
        SELECT teammate_id, COALESCE(SUM(cost_usd), 0)::text AS cost
        FROM attribution_record
        WHERE ts_event >= ${monthStart.toISOString()}::timestamptz
          AND cost_basis <> 'telemetry-only'
          AND identity_state IS DISTINCT FROM 'provisional'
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

  let alerted = 0
  let skippedExisting = 0
  for (const r of rows) {
    const actual = Number(r.actual_cost)
    const otel = Number(r.otel_cost)
    if (actual <= 0) continue
    const gapUsd = actual - otel
    const gapPct = gapUsd / actual
    if (gapPct < pctBar || gapUsd < usdBar) continue

    const month = monthStart.toISOString().slice(0, 7)
    const reported = await reportCondition(
      db,
      'reconciliation-gap',
      { key: `teammate-month:${r.teammate_id}:${month}`, teammateId: r.teammate_id },
      {
        line: `${gapUsd.toLocaleString('en-US', { style: 'currency', currency: 'USD' })} (${(gapPct * 100).toFixed(0)}%) of the Claude usage Anthropic reports for you this month has no recorded session`,
        anthropic_actual_usd: actual,
        otel_attributed_usd: otel,
        gap_usd: gapUsd,
        gap_pct: gapPct,
        month,
        note: 'Anthropic actuals show materially more spend than TokenScope attributed this month — emission may have dropped for a window. If you know the gap window, /tokenscope:backfill can re-emit recent local transcripts (advisory). Otherwise check /tokenscope:status.',
        href: '/usage',
      },
    )
    if (!reported.opened) {
      skippedExisting += 1
      continue
    }
    alerted += 1
    await recordAuditEvent(db, {
      eventType: 'reconciliation-gap-flagged',
      actorSystem: 'reconciliation-gap',
      subjectKind: 'teammate',
      subjectId: r.teammate_id,
      payload: { anthropic_actual_usd: actual, otel_attributed_usd: otel, gap_usd: gapUsd, gap_pct: gapPct, month },
    })
  }

  await clearUnseen(db, 'reconciliation-gap', runStarted)

  return { teammatesScanned: rows.length, gapsAlerted: alerted, skippedExisting }
}
