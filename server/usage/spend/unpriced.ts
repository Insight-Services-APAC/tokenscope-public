import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { creditPricedToolsSql, rateCardToolsSql } from '../../../shared/usage/provider-capabilities'
import { rollupUnpricedTokens } from '../codex-pricing'
import { liveOf, m365UnpricedCreditsSql, rollupLive, unitDailyLive } from '../m365-lane'

// why(invariant): the one rule for "this usage has no price", above zero when the row holds any. The provider table says which tools a rate card prices and which a credit price does; a row of any other tool with no dollars is a real zero.
// why(perf): the credit price is looked up only on a row that carries such credits, inside the read that already holds the row.
function unpriced(alias: string, day: SQL, rateCard: SQL): SQL {
  const a = sql.raw(alias)
  return sql`(CASE WHEN ${a}.tool IN (${rateCardToolsSql()}) THEN ${rateCard}
                   WHEN ${a}.tool IN (${creditPricedToolsSql()}) THEN COALESCE(${m365UnpricedCreditsSql(day, sql`${a}.credits`)}, 0)
                   ELSE 0 END)`
}

// why(invariant): the two forms agree, so a figure reads the same from the rollup and from the live view.
export function rollupUnpriced(alias: string): SQL {
  const a = sql.raw(alias)
  return unpriced(alias, sql`${a}.day`, sql`${rollupUnpricedTokens(alias)} + ${a}.unpriced_records`)
}

export function liveUnpriced(alias: string): SQL {
  const a = sql.raw(alias)
  return unpriced(alias, sql`(${a}.ts_event AT TIME ZONE 'UTC')::date`, sql`COALESCE(${a}.unpriced_tokens, 0) + COALESCE(${a}.unpriced_records, 0)`)
}

// why(invariant): the same rule over the complete view, which has the event's own "no rate" record and, on a provider row, only tokens with no dollars.
export function completeUnpriced(alias: string): SQL {
  const a = sql.raw(alias)
  return unpriced(alias, sql`(${a}.ts_event AT TIME ZONE 'UTC')::date`, sql`CASE WHEN COALESCE(${a}.rate_unavailable, ${a}.cost_usd = 0 AND COALESCE(${a}.tokens, 0) > 0) THEN 1 ELSE 0 END`)
}

// why(invariant): the test for the report engine's scoped rollup read, which goes by the view's own name.
export const scopedRollupUnpriced = (): SQL => rollupUnpriced('v_usage_rollup_current')

// why(invariant): whether a project's rolled-up days from `from` through `through` hold usage with no price, to ride a statement that already runs.
export function projectUnpricedSql(projectId: SQL, from: string, through: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${rollupLive} np
     WHERE np.project_id = ${projectId} AND np.day >= ${from}::date AND np.day <= ${through}::date
       AND ${rollupUnpriced('np')} > 0)`
}

// why(invariant): the Business Units whose days [from, to) hold rate-card usage with no price, placed as their totals are. A day waiting to be summed keeps its dollars where they were last placed, so every unit holding part of one is named.
export function unitsWithUnpricedRateCardSql(units: SQL, days: { from: string; to: string }): SQL {
  const unpriced = sql`np.tool IN (${rateCardToolsSql()}) AND np.day >= ${days.from}::date AND np.day < ${days.to}::date AND ${rollupUnpriced('np')} > 0`
  return sql`
    SELECT np.cost_owning_unit_id::text AS unit_id FROM ${rollupLive} np
     WHERE np.usage_provenance <> 'provider-usage' AND np.cost_owning_unit_id = ANY(${units}) AND ${unpriced}
    UNION
    SELECT c.cost_owning_unit_id::text FROM ${rollupLive} np
      JOIN teammate t ON t.id = np.teammate_id
      JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
     WHERE np.usage_provenance = 'provider-usage' AND c.cost_owning_unit_id = ANY(${units}) AND ${unpriced}
    UNION
    SELECT a.cost_owning_unit_id::text FROM usage_unit_dirty d
      JOIN ${unitDailyLive} a ON a.day = d.day AND a.tool = d.tool
     WHERE a.usage_provenance = 'provider-usage' AND a.cost_owning_unit_id = ANY(${units})
       AND EXISTS (SELECT 1 FROM ${rollupLive} np
                    WHERE np.day = d.day AND np.tool = d.tool AND np.usage_provenance = 'provider-usage' AND ${unpriced})`
}

// why(invariant): whether a person's usage on no project holds any with no price, read in the caller's snapshot and under its gate, so it speaks of the amount read beside it.
// why(perf): settled days come from the rollup and only the days after it from the live view; the whole month live took a second a person.
export async function personNoProjectUnpriced(
  tx: PostgresJsDatabase<Record<string, unknown>>,
  teammateId: string,
  window: { startIso: string; endIso: string },
  gate: { settledThrough: string } | null,
): Promise<boolean> {
  const startDay = window.startIso.slice(0, 10)
  const liveFrom = gate === null || gate.settledThrough < startDay ? window.startIso : new Date(Date.parse(`${gate.settledThrough}T00:00:00.000Z`) + 86_400_000).toISOString()
  const personNoProjectSettled = gate === null
    ? sql`FALSE`
    : sql`EXISTS (SELECT 1 FROM ${rollupLive} np
                   WHERE np.teammate_id = ${teammateId}::uuid AND np.project_id IS NULL
                     AND np.day >= ${startDay}::date AND np.day <= ${gate.settledThrough}::date
                     AND ${rollupUnpriced('np')} > 0)`
  const [row] = await tx.execute<{ unpriced: boolean }>(sql`
    SELECT ${personNoProjectSettled}
        OR EXISTS (SELECT 1 FROM m365_session ms
                    WHERE ms.teammate_id = ${teammateId}::uuid AND ms.project_id IS NULL
                      AND ms.day >= ${startDay}::date AND ms.day <= ${window.endIso.slice(0, 10)}::date
                      AND ms.credits > 0 AND public.m365_credit_usd(ms.day) IS NULL)
        OR EXISTS (SELECT 1 FROM ${liveOf('v_resolved_usage')} u
                    WHERE u.teammate_id = ${teammateId}::uuid AND u.project_id IS NULL
                      AND u.ts_event >= ${liveFrom}::timestamptz AND u.ts_event < ${window.endIso}::timestamptz
                      AND ${liveUnpriced('u')} > 0) AS unpriced`)
  return row?.unpriced === true
}
