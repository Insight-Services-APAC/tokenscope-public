import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'

export interface HeartbeatCoverageResult {
  sessionsScanned: number
  quarantined: number
  resolved: number
  notEvaluable: number
}

function graceMinutes(): number {
  const raw = Number(process.env.NUXT_HEARTBEAT_GRACE_MINUTES)
  return Number.isFinite(raw) && raw > 0 ? raw : 35
}

function lookbackDays(): number {
  const raw = Number(process.env.NUXT_HEARTBEAT_LOOKBACK_DAYS)
  return Number.isFinite(raw) && raw > 0 ? raw : 7
}

interface CoverageRow extends Record<string, unknown> {
  conversation_id: string
  instance_id: string
  teammate_id: string
  region_id: string
  org_unit_id: string
  session_ts_start: string
  session_ts_end: string
  instance_ts_start: string
  last_bearer_at: string | null
  cost_usd: string
  tokens: string
  covered: boolean
}

export async function runHeartbeatCoverage(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date; graceMinutes?: number; lookbackDays?: number },
): Promise<HeartbeatCoverageResult> {
  const now = opts?.now ?? new Date()
  const grace = opts?.graceMinutes ?? graceMinutes()
  const lookback = opts?.lookbackDays ?? lookbackDays()
  const lookbackCutoff = new Date(now.getTime() - lookback * 24 * 60 * 60 * 1000)

  const rows = await db.execute<CoverageRow>(sql`
    WITH session_window AS (
      SELECT
        COALESCE(ar.claude_session_id, ar.instance_id::text) AS conversation_id,
        ar.instance_id                                       AS instance_id,
        MIN(ar.ts_event)                                     AS session_ts_start,
        MAX(ar.ts_event)                                     AS session_ts_end,
        SUM(ar.cost_usd)                                     AS cost_usd,
        SUM(ar.tokens)                                       AS tokens
      FROM attribution_record ar
      WHERE ar.ts_event >= ${lookbackCutoff.toISOString()}::timestamptz
        AND ar.tool = 'claude-code'
      GROUP BY COALESCE(ar.claude_session_id, ar.instance_id::text), ar.instance_id
    )
    SELECT
      sw.conversation_id                       AS conversation_id,
      sw.instance_id::text                     AS instance_id,
      ia.teammate_id::text                     AS teammate_id,
      ia.region_id::text                       AS region_id,
      ia.org_unit_id::text                     AS org_unit_id,
      sw.session_ts_start::text                AS session_ts_start,
      sw.session_ts_end::text                  AS session_ts_end,
      ia.ts_start::text                        AS instance_ts_start,
      ia.last_bearer_at::text                  AS last_bearer_at,
      sw.cost_usd::text                        AS cost_usd,
      sw.tokens::text                          AS tokens,
      (
        sw.session_ts_start >= ia.ts_start - (${grace} || ' minutes')::interval
        AND sw.session_ts_end <= COALESCE(ia.ts_actual_end, ia.last_bearer_at) + (${grace} || ' minutes')::interval
      )                                        AS covered
    FROM session_window sw
    JOIN instance_attestation ia ON ia.instance_id = sw.instance_id
    WHERE ia.last_bearer_at IS NOT NULL
  `)

  const [notEvaluableRow] = await db.execute<{ n: string }>(sql`
    SELECT count(*)::text AS n FROM (
      SELECT DISTINCT COALESCE(ar.claude_session_id, ar.instance_id::text) AS conversation_id,
             ar.instance_id AS instance_id
      FROM attribution_record ar
      WHERE ar.ts_event >= ${lookbackCutoff.toISOString()}::timestamptz
        AND ar.tool <> 'claude-code'
    ) non_claude
  `)
  const notEvaluable = Number(notEvaluableRow?.n ?? 0)

  let quarantined = 0
  const nowIso = now.toISOString()

  for (const r of rows) {
    if (r.covered) continue

    const upserted = await db.execute<{ inserted: boolean }>(sql`
      INSERT INTO session_quarantine (
        conversation_id, instance_id, teammate_id, region_id, org_unit_id,
        session_ts_start, session_ts_end, instance_ts_start, last_bearer_at,
        cost_usd, tokens, reason, detected_at, updated_at, resolved_at
      ) VALUES (
        ${r.conversation_id}, ${r.instance_id}::uuid, ${r.teammate_id}::uuid,
        ${r.region_id}::uuid, ${r.org_unit_id}::uuid,
        ${r.session_ts_start}::timestamptz, ${r.session_ts_end}::timestamptz,
        ${r.instance_ts_start}::timestamptz, ${r.last_bearer_at}::timestamptz,
        ${r.cost_usd}::numeric, ${r.tokens}::bigint, 'no-covering-heartbeat',
        ${nowIso}::timestamptz, ${nowIso}::timestamptz, NULL
      )
      ON CONFLICT (conversation_id, instance_id) DO UPDATE SET
        session_ts_start = EXCLUDED.session_ts_start,
        session_ts_end   = EXCLUDED.session_ts_end,
        last_bearer_at   = EXCLUDED.last_bearer_at,
        cost_usd         = EXCLUDED.cost_usd,
        tokens           = EXCLUDED.tokens,
        updated_at       = EXCLUDED.updated_at,
        resolved_at      = NULL
        -- why(security): only touch our own rows; the unique key is shared with the forgery-quarantine lane.
        WHERE session_quarantine.reason = 'no-covering-heartbeat'
      RETURNING (xmax = 0) AS inserted
    `)
    const wasNew = [...upserted][0]?.inserted === true
    quarantined += 1
    if (wasNew) {
      await recordAuditEvent(db, {
        eventType: 'spend-quarantined',
        actorSystem: 'heartbeat-coverage',
        subjectKind: 'teammate',
        subjectId: r.teammate_id,
        payload: {
          conversation_id: r.conversation_id,
          instance_id: r.instance_id,
          session_ts_start: r.session_ts_start,
          session_ts_end: r.session_ts_end,
          last_bearer_at: r.last_bearer_at,
          cost_usd: r.cost_usd,
          reason: 'no-covering-heartbeat',
          note: 'INFORMATIONAL detection — no auto-revoke/delete. Pending reconciliation.',
        },
      })
    }
  }

  const coveredKeys = [...rows]
    .filter((r) => r.covered)
    .map((r) => ({ conversation_id: r.conversation_id, instance_id: r.instance_id }))

  let resolved = 0
  for (const k of coveredKeys) {
    const res = await db.execute<{ id: string }>(sql`
      UPDATE session_quarantine
         SET resolved_at = ${nowIso}::timestamptz, updated_at = ${nowIso}::timestamptz
       WHERE conversation_id = ${k.conversation_id}
         AND instance_id = ${k.instance_id}::uuid
         AND resolved_at IS NULL
         -- why(security): only resolve our own rows; the unique key is shared with the forgery-quarantine lane.
         AND reason = 'no-covering-heartbeat'
      RETURNING id::text AS id
    `)
    resolved += [...res].length
  }

  return { sessionsScanned: rows.length, quarantined, resolved, notEvaluable }
}
