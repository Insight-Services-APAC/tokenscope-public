import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { breaksUsageDownSql } from '../db/person-facts'
import { requestRollupRebuild } from '../usage/rollup-rebuild'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from '../usage/provider-retention'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_TOOL = M365_COPILOT_TOOL

// why(perf): both are SECURITY DEFINER functions, which Postgres cannot inline, so called bare they run once per Microsoft 365 row; as a sub-select they run once per statement (an InitPlan), with the same answer, since both are STABLE.
export function m365RowVisibleSql(tool: SQL): SQL {
  return sql`(${tool} IS DISTINCT FROM ${M365_TOOL} OR (SELECT public.m365_usage_visible()))`
}

export function m365RowBuiltSql(tool: SQL): SQL {
  return sql`(${tool} IS DISTINCT FROM ${M365_TOOL} OR (SELECT public.m365_usage_on()))`
}

export function hasAmountSql(alias: SQL): SQL {
  return sql`(${alias}.cost_usd > 0 OR COALESCE(${alias}.credits, 0) > 0)`
}

export interface M365PeopleSettings {
  fetchDial: number
  askDial: number
  ingestCap: number | null
}

export const M365_PEOPLE_DEFAULTS: M365PeopleSettings = { fetchDial: 2500, askDial: 2500, ingestCap: 1000 }

export async function peopleSettings(db: Pick<Db, 'execute'>): Promise<M365PeopleSettings> {
  const [r] = [
    ...(await db.execute<{ fetch_dial: string; ask_dial: string; ingest_cap: number | null }>(sql`
      SELECT fetch_dial::text AS fetch_dial, ask_dial::text AS ask_dial, ingest_cap FROM m365_people_setting WHERE key = 'policy'`)),
  ]
  if (!r) return M365_PEOPLE_DEFAULTS
  return { fetchDial: Number(r.fetch_dial), askDial: Number(r.ask_dial), ingestCap: r.ingest_cap === null ? null : Number(r.ingest_cap) }
}

export function heldSessionsOverrunSql(day: string, people: string[]): SQL {
  return sql`
    UPDATE m365_detail_fetch df SET overrun = h.over, fetched_at = now()
      FROM (
        SELECT pd.teammate_id, pd.day, COALESCE(sum(ms.credits) FILTER (WHERE ms.credits > 0), 0) > pd.credits + 0.000000001 AS over
          FROM m365_person_day pd
          LEFT JOIN m365_session ms ON ms.teammate_id = pd.teammate_id AND ms.day = pd.day
         WHERE pd.day = ${day}::date AND pd.teammate_id = ANY(${sql.param(people)}::uuid[])
         GROUP BY pd.teammate_id, pd.day, pd.credits
      ) h
     WHERE df.teammate_id = h.teammate_id AND df.day = h.day AND df.overrun IS DISTINCT FROM h.over`
}

export function writeRestOfDaySql(pairs: SQL): SQL {
  return sql`
    WITH k AS (${pairs}),
    src AS (
      SELECT pd.teammate_id, pd.day, t.region_id, t.org_unit_id,
             CASE WHEN COALESCE(df.overrun, false) THEN pd.credits
                  ELSE GREATEST(pd.credits - COALESCE(s.kept, 0), 0) END AS rest
        FROM k
        JOIN m365_person_day pd ON pd.teammate_id = k.teammate_id AND pd.day = k.day
        JOIN teammate t ON t.id = pd.teammate_id
        LEFT JOIN m365_detail_fetch df ON df.teammate_id = pd.teammate_id AND df.day = pd.day
        LEFT JOIN LATERAL (
          SELECT sum(ms.credits) AS kept FROM m365_session ms WHERE ms.teammate_id = pd.teammate_id AND ms.day = pd.day
        ) s ON true
       WHERE ${breaksUsageDownSql(sql`t`)}
    )
    INSERT INTO unaccounted_usage AS uu
      (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits, source, model_gap_reason, computed_at)
    SELECT teammate_id, region_id, org_unit_id, day, ${M365_TOOL},
           COALESCE(round(rest * public.m365_credit_usd(day), 6), 0), 0, rest, 'api-reconciled', 'provider-day-grain', now()
      FROM src
    ON CONFLICT (teammate_id, day, tool) DO UPDATE
       SET cost_usd = EXCLUDED.cost_usd, credits = EXCLUDED.credits, computed_at = now()
     WHERE (uu.cost_usd, uu.credits) IS DISTINCT FROM (EXCLUDED.cost_usd, EXCLUDED.credits)
    RETURNING 1`
}

export function pairsSql(pairs: ReadonlyArray<{ teammateId: string; day: string }>): SQL {
  const rows = pairs.map((p) => ({ teammate_id: p.teammateId, day: p.day }))
  return sql`SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS k(teammate_id uuid, day date)`
}

export async function requestM365Rebuild(tx: Pick<Db, 'execute'>, reason: string, fromDay: string | null = null): Promise<{ personDays: number }> {
  const [span] = [
    ...(await tx.execute<{ first_day: string | null; last_day: string | null; n: number }>(sql`
      SELECT min(day)::text AS first_day, max(day)::text AS last_day, count(*)::int AS n
        FROM m365_person_day WHERE ${fromDay === null ? sql`TRUE` : sql`day >= ${fromDay}::date`}`)),
  ]
  if (!span?.first_day || !span.last_day) return { personDays: 0 }
  await requestRollupRebuild(tx as Db, {
    dedupeKey: `m365-rebuild:${reason}`,
    people: null,
    firstDay: span.first_day,
    lastDay: span.last_day,
    tool: M365_TOOL,
    reason,
  })
  return { personDays: Number(span.n) }
}

// why(invariant): switching off keeps the rows below the provider archive floor, because the rollup never rebuilds a day there and a switch back on could not restore them.
export async function dropM365Rollup(tx: Pick<Db, 'execute'>): Promise<void> {
  await tx.execute(sql`DELETE FROM usage_rollup_daily WHERE tool = ${M365_TOOL} AND day >= ${PROVIDER_ARCHIVE_FLOOR_SQL}`)
  await tx.execute(sql`DELETE FROM usage_unit_daily WHERE tool = ${M365_TOOL} AND day >= ${PROVIDER_ARCHIVE_FLOOR_SQL}`)
}

export async function afterCreditPriceChange(tx: Pick<Db, 'execute'>, month: string): Promise<{ personDays: number }> {
  await tx.execute(sql`
    UPDATE unaccounted_usage uu
       SET cost_usd = COALESCE(round(uu.credits * public.m365_credit_usd(uu.day), 6), 0), computed_at = now()
     WHERE uu.tool = ${M365_TOOL} AND uu.credits IS NOT NULL AND uu.day >= ${month}::date
       AND uu.cost_usd IS DISTINCT FROM COALESCE(round(uu.credits * public.m365_credit_usd(uu.day), 6), 0)`)
  return requestM365Rebuild(tx, 'Microsoft 365 credit price changed', month)
}
