import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { CLAUDE_FAMILY_TOOLS } from '../../shared/usage/surface'
import { corroboratedOtelDaily } from './corroborated-otel'
import { advisoryXactLock } from '../db/advisory-lock'
import { recordAuditEvent } from '../db/audit'
import {
  hasActivePersonalSubscription,
  personalSubscriptionLockKey,
} from '../governance/personal-subscription'

type Db = PostgresJsDatabase<typeof schema>

export const OVER_EMISSION_MIN_USD = 25.0
export const OVER_EMISSION_REL = 1.0
export const OVER_EMISSION_SETTLED_LAG_DAYS = 3
export const OVER_EMISSION_REFLAG_FACTOR = 1.5

export const OVER_EMISSION_NO_BILL_FLOOR_USD = 250.0

export const OVER_EMISSION_REASON_API_UNCORROBORATED = 'api-uncorroborated'
export const OVER_EMISSION_REASON_NO_BILL = 'no-bill-to-corroborate'

export interface OverEmissionOptions {
  startDate: string
  endDate: string
  teammateId?: string
  settledLagDays?: number
  dispatchPersonalPrompts?: boolean
}

export interface OverEmissionResult {
  flagged: number
  totalOverUsd: number
  noBillFlagged: number
  totalNoBillUsd: number
  personalPromptsDispatched: number
}

export async function detectOverEmission(db: Db, opts: OverEmissionOptions): Promise<OverEmissionResult> {
  const runStarted = await startRun(db)
  const teammateFilterApi = opts.teammateId ? sql`AND teammate_id = ${opts.teammateId}::uuid` : sql``
  const teammateFilterOtel = opts.teammateId ? sql`AND ar.teammate_id = ${opts.teammateId}::uuid` : sql``

  const lag = opts.settledLagDays ?? OVER_EMISSION_SETTLED_LAG_DAYS
  const cutoff = new Date(`${opts.endDate}T00:00:00.000Z`)
  cutoff.setUTCDate(cutoff.getUTCDate() - lag)
  const settledBefore = cutoff.toISOString().slice(0, 10)

  const computed = sql`
    WITH api AS (
      SELECT teammate_id, day, tool, usage_usd AS api_usd
      FROM v_teammate_usage_daily
      WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date ${teammateFilterApi}
    ),
    otel AS (${corroboratedOtelDaily({
      startExpr: sql`${opts.startDate}::date::timestamptz`,
      endExpr: sql`(${opts.endDate}::date + 1)::timestamptz`,
      extra: teammateFilterOtel,
      withTool: true,
      withTokens: false,
    })}),
    recon AS (
      SELECT otel.teammate_id, otel.day, otel.tool,
             otel.otel_usd,
             COALESCE(api.api_usd, 0) AS api_usd,
             GREATEST(0, otel.otel_usd - COALESCE(api.api_usd, 0)) AS over_usd
      FROM otel
      LEFT JOIN api ON api.teammate_id = otel.teammate_id AND api.day = otel.day AND api.tool = otel.tool
    ),
    material AS (
      SELECT * FROM recon
      WHERE api_usd > 0
        AND over_usd > GREATEST(${OVER_EMISSION_MIN_USD}, ${OVER_EMISSION_REL} * api_usd)
        AND day <= ${settledBefore}::date
    ),
    material_no_bill AS (
      SELECT recon.* FROM recon
      WHERE api_usd = 0
        AND over_usd > ${OVER_EMISSION_NO_BILL_FLOOR_USD}
        AND day <= ${settledBefore}::date
        AND NOT EXISTS (
          SELECT 1 FROM personal_subscription_declaration psd
          WHERE psd.teammate_id = recon.teammate_id AND psd.tool = recon.tool AND psd.revoked_at IS NULL
        )
    )`

  const flagged = await db.execute<{ id: string }>(sql`
    ${computed},
    written AS (
    INSERT INTO over_emission (teammate_id, region_id, org_unit_id, day, tool, otel_usd, api_usd, over_usd, reason, computed_at)
    SELECT m.teammate_id, t.region_id, t.org_unit_id, m.day, m.tool,
           m.otel_usd::numeric(14,6), m.api_usd::numeric(14,6), m.over_usd::numeric(14,6),
           ${OVER_EMISSION_REASON_API_UNCORROBORATED}, now()
    FROM material m JOIN teammate t ON t.id = m.teammate_id
    ON CONFLICT (teammate_id, day, tool) DO UPDATE SET
      otel_usd = EXCLUDED.otel_usd, api_usd = EXCLUDED.api_usd, over_usd = EXCLUDED.over_usd,
      reason = EXCLUDED.reason, computed_at = now(),
      state = CASE
        WHEN over_emission.state <> 'open'
          AND over_emission.resolved_over_usd IS NOT NULL
          AND EXCLUDED.over_usd > over_emission.resolved_over_usd * ${OVER_EMISSION_REFLAG_FACTOR}
        THEN 'open' ELSE over_emission.state END,
      resolved_at = CASE
        WHEN over_emission.state <> 'open'
          AND over_emission.resolved_over_usd IS NOT NULL
          AND EXCLUDED.over_usd > over_emission.resolved_over_usd * ${OVER_EMISSION_REFLAG_FACTOR}
        THEN NULL ELSE over_emission.resolved_at END
    WHERE (over_emission.otel_usd, over_emission.api_usd, over_emission.over_usd, over_emission.reason)
            IS DISTINCT FROM (EXCLUDED.otel_usd, EXCLUDED.api_usd, EXCLUDED.over_usd, EXCLUDED.reason)
       OR (over_emission.state <> 'open'
           AND over_emission.resolved_over_usd IS NOT NULL
           AND EXCLUDED.over_usd > over_emission.resolved_over_usd * ${OVER_EMISSION_REFLAG_FACTOR})
    RETURNING 1
    )
    SELECT m.teammate_id::text AS id FROM material m JOIN teammate t ON t.id = m.teammate_id
  `)

  await db.execute(sql`
    ${computed}
    INSERT INTO over_emission (teammate_id, region_id, org_unit_id, day, tool, otel_usd, api_usd, over_usd, reason, computed_at)
    SELECT n.teammate_id, t.region_id, t.org_unit_id, n.day, n.tool,
           n.otel_usd::numeric(14,6), n.api_usd::numeric(14,6), n.over_usd::numeric(14,6),
           ${OVER_EMISSION_REASON_NO_BILL}, now()
    FROM material_no_bill n JOIN teammate t ON t.id = n.teammate_id
    ON CONFLICT (teammate_id, day, tool) DO UPDATE SET
      otel_usd = EXCLUDED.otel_usd, api_usd = EXCLUDED.api_usd, over_usd = EXCLUDED.over_usd,
      reason = EXCLUDED.reason, computed_at = now()
    WHERE (over_emission.otel_usd, over_emission.api_usd, over_emission.over_usd, over_emission.reason)
            IS DISTINCT FROM (EXCLUDED.otel_usd, EXCLUDED.api_usd, EXCLUDED.over_usd, EXCLUDED.reason)
  `)

  await db.execute(sql`
    ${computed}
    UPDATE over_emission oe SET over_usd = 0, computed_at = now()
    WHERE oe.over_usd > 0
      AND oe.day >= ${opts.startDate}::date AND oe.day <= ${opts.endDate}::date
      ${opts.teammateId ? sql`AND oe.teammate_id = ${opts.teammateId}::uuid` : sql``}
      AND NOT EXISTS (
        SELECT 1 FROM material m
        WHERE m.teammate_id = oe.teammate_id AND m.day = oe.day AND m.tool = oe.tool
      )
      AND NOT EXISTS (
        SELECT 1 FROM material_no_bill n
        WHERE n.teammate_id = oe.teammate_id AND n.day = oe.day AND n.tool = oe.tool
      )
  `)

  const [agg] = await db.execute<{ n: string; usd: string }>(sql`
    SELECT COUNT(*) FILTER (WHERE state = 'open' AND over_usd > 0)::text AS n,
           COALESCE(SUM(over_usd) FILTER (WHERE state = 'open' AND over_usd > 0), 0)::text AS usd
    FROM over_emission
    WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date
      AND reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED}
      ${opts.teammateId ? sql`AND teammate_id = ${opts.teammateId}::uuid` : sql``}
  `)

  const promptRows =
    opts.dispatchPersonalPrompts === false
      ? []
      : await db.execute<{
          teammate_id: string
          tool: string
          signal_month: string
          usage_usd: string
          days: string
          first_day: string
          last_day: string
        }>(sql`
          ${computed}
          SELECT teammate_id::text AS teammate_id,
                 tool,
                 to_char(day, 'YYYY-MM') AS signal_month,
                 SUM(over_usd)::text AS usage_usd,
                 COUNT(*)::text AS days,
                 MIN(day)::text AS first_day,
                 MAX(day)::text AS last_day
          FROM material_no_bill
          WHERE tool IN (${sql.join(CLAUDE_FAMILY_TOOLS.map((tool) => sql`${tool}`), sql`, `)})
          GROUP BY teammate_id, tool, to_char(day, 'YYYY-MM')
          ORDER BY teammate_id, tool, signal_month
        `)

  const [noBillAgg] = await db.execute<{
    n: string
    usd: string
  }>(sql`
    ${computed}
    SELECT COUNT(*)::text AS n, COALESCE(SUM(over_usd), 0)::text AS usd
    FROM material_no_bill
  `)

  let personalPromptsDispatched = 0
  for (const prompt of promptRows) {
    personalPromptsDispatched += await db.transaction(async (tx) => {
      const keyArgs = { teammateId: prompt.teammate_id, tool: prompt.tool }
      await tx.execute(advisoryXactLock('personalSubscription', personalSubscriptionLockKey(keyArgs)))
      if (await hasActivePersonalSubscription(tx, keyArgs)) return 0

      const r = await reportCondition(
        tx,
        'personal-subscription-prompt',
        {
          key: `teammate-tool-month:${prompt.teammate_id}:${prompt.tool}:${prompt.signal_month}`,
          teammateId: prompt.teammate_id,
        },
        {
          line: `Could your ${prompt.tool} usage be from a personal subscription?`,
          kind: 'likely-personal-subscription',
          tool: prompt.tool,
          signalMonth: prompt.signal_month,
          usageUsd: Number(prompt.usage_usd),
          days: Number(prompt.days),
          firstDay: prompt.first_day,
          lastDay: prompt.last_day,
          actionHref: '/account#personal-subscription',
          href: '/account#personal-subscription',
          relatedEntityKind: 'teammate',
          relatedEntityId: prompt.teammate_id,
        },
      )
      return r.delivered
    })
  }
  if (opts.dispatchPersonalPrompts !== false && !opts.teammateId) await clearUnseen(db, 'personal-subscription-prompt', runStarted)

  return {
    flagged: flagged.length,
    totalOverUsd: Number(agg?.usd ?? 0),
    noBillFlagged: Number(noBillAgg?.n ?? 0),
    totalNoBillUsd: Number(noBillAgg?.usd ?? 0),
    personalPromptsDispatched,
  }
}

export const STRAY_QUARANTINE_SWEEP_LIMIT = 200

export interface StrayQuarantineSweepResult {
  lifted: number
}

export async function sweepStrayQuarantines(
  db: Db,
  opts?: { limit?: number },
): Promise<StrayQuarantineSweepResult> {
  const limit = opts?.limit ?? STRAY_QUARANTINE_SWEEP_LIMIT
  // why(perf): the conversation key is spelled as an OR so the claude_session_id index can serve it
  const stray = sql`
    EXISTS (
      SELECT 1 FROM attribution_record ar
      WHERE ar.teammate_id = oe.teammate_id
        AND (ar.claude_session_id = oe.quarantined_conversation_id
             OR (ar.claude_session_id IS NULL AND ar.instance_id::text = oe.quarantined_conversation_id))
        AND ((ar.ts_event AT TIME ZONE 'UTC')::date <> oe.day OR ar.tool <> oe.tool)
    )`
  const openQuarantine = sql`
    EXISTS (
      SELECT 1 FROM session_quarantine sq
      WHERE sq.teammate_id = oe.teammate_id
        AND sq.conversation_id = oe.quarantined_conversation_id
        AND sq.reason = 'api-uncorroborated'
        AND sq.resolved_at IS NULL
    )`

  const candidates = await db.execute<{ id: string }>(sql`
    SELECT oe.id::text AS id
    FROM over_emission oe
    WHERE oe.quarantined_conversation_id IS NOT NULL
      AND ${openQuarantine}
      AND ${stray}
    ORDER BY oe.day, oe.id
    LIMIT ${limit}
  `)

  let lifted = 0
  for (const c of candidates) {
    lifted += await db.transaction(async (tx) => {
      const flagRows = await tx.execute<{
        teammate_id: string; day: string; tool: string; state: string; conversation_id: string
      }>(sql`
        SELECT oe.teammate_id::text AS teammate_id, oe.day::text AS day, oe.tool, oe.state,
               oe.quarantined_conversation_id AS conversation_id
        FROM over_emission oe
        WHERE oe.id = ${c.id}::uuid
          AND oe.quarantined_conversation_id IS NOT NULL
          AND ${openQuarantine}
          AND ${stray}
        FOR UPDATE OF oe
      `)
      const flag = [...flagRows][0]
      if (!flag) return 0

      const liftedRows = await tx.execute<{ id: string }>(sql`
        UPDATE session_quarantine
           SET resolved_at = now(), updated_at = now()
         WHERE teammate_id = ${flag.teammate_id}::uuid
           AND conversation_id = ${flag.conversation_id}
           AND reason = 'api-uncorroborated'
           AND resolved_at IS NULL
        RETURNING id::text AS id
      `)
      await tx.execute(sql`
        UPDATE over_emission
           SET state = 'escalated', resolved_at = now(), resolved_by = NULL
         WHERE id = ${c.id}::uuid
      `)
      await tx.execute(sql`
        INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
        VALUES (${flag.teammate_id}::uuid, statement_timestamp())
        ON CONFLICT (teammate_id) DO UPDATE SET requested_at = GREATEST(usage_rollup_refresh.requested_at + interval '1 microsecond', statement_timestamp())
      `)
      await recordAuditEvent(tx, {
        eventType: 'over-emission-quarantine-lifted',
        actorSystem: 'usage-reconciliation',
        subjectKind: 'over-emission',
        subjectId: c.id,
        payload: {
          teammate_id: flag.teammate_id,
          conversation_id: flag.conversation_id,
          flag_day: flag.day,
          flag_tool: flag.tool,
          previous_state: flag.state,
          new_state: 'escalated',
          session_quarantine_ids: [...liftedRows].map((r) => r.id),
          reason: 'conversation has usage outside the flag\'s (UTC day, tool) cell',
        },
      })
      return 1
    })
  }
  return { lifted }
}
