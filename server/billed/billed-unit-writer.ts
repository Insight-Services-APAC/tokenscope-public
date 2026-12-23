import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { CHARGED_FUNDING_CLASSES } from '../m365/runout'
import { companyChargeback } from '../m365/company'
import { livePrices } from '../m365/prices'
import { BILLED_OTHER_TOOL } from './billed-classes'
import { recordBilledCoverage } from './billed-settled'
import { billRowsSql } from '../usage/spend/billed'
import { shiftUtcDay, utcMonthEnd } from '../../shared/reports/clock'
import { OPENAI_BILL_PROVIDER, UNLISTED_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const MAX_BILLED_MONTHS_PER_RUN = 24

const RECENT_MICROSOFT_MONTHS = 2

export function recentMonths(now: Date, count: number): string[] {
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    out.push(d.toISOString().slice(0, 10))
  }
  return out
}

export async function markBilledPlacementMoves(db: Db): Promise<number> {
  const [row] = [
    ...(await db.execute<{ moved: string }>(sql`
      WITH placed AS (
        SELECT t.id AS teammate_id, t.region_id, c.cost_owning_unit_id
          FROM teammate t
          LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
      ),
      changed AS (
        SELECT p.teammate_id, p.region_id, p.cost_owning_unit_id, (s.teammate_id IS NOT NULL) AS known
          FROM placed p
          LEFT JOIN billed_unit_placement s ON s.teammate_id = p.teammate_id
         WHERE s.teammate_id IS NULL
            OR (s.region_id, s.cost_owning_unit_id) IS DISTINCT FROM (p.region_id, p.cost_owning_unit_id)
      ),
      marked AS (
        INSERT INTO billed_unit_dirty (month, scope)
        SELECT DISTINCT date_trunc('month', a.date)::date, 'bill'
          FROM actual_spend a
          JOIN changed c ON c.teammate_id = a.teammate_id AND c.known
        UNION
        SELECT date_trunc('month', o.usage_day)::date, 'bill'
          FROM openai_workspace_bill_day o
          JOIN openai_workspace_user u ON u.connection_id = o.connection_id AND u.provider_user_id = o.provider_user_id
          JOIN changed c ON c.teammate_id = u.teammate_id AND c.known
        ON CONFLICT (month, scope) DO UPDATE SET marked_at = statement_timestamp()
        RETURNING 1
      ),
      recorded AS (
        INSERT INTO billed_unit_placement (teammate_id, region_id, cost_owning_unit_id)
        SELECT teammate_id, region_id, cost_owning_unit_id FROM changed
        ON CONFLICT (teammate_id) DO UPDATE
          SET region_id = EXCLUDED.region_id, cost_owning_unit_id = EXCLUDED.cost_owning_unit_id
        RETURNING 1
      )
      SELECT (SELECT COUNT(*) FROM changed WHERE known)::text AS moved,
             (SELECT COUNT(*) FROM marked)::text AS marked,
             (SELECT COUNT(*) FROM recorded)::text AS recorded`)),
  ]
  return Number(row?.moved ?? 0)
}

export async function markMicrosoftMonths(db: Db, now: Date): Promise<number> {
  const recent = recentMonths(now, RECENT_MICROSOFT_MONTHS)
  const rows = await db.execute<{ n: string }>(sql`
    WITH marked AS (
      INSERT INTO billed_unit_dirty (month, scope)
      SELECT month, 'microsoft' FROM (
        SELECT date_trunc('month', day)::date AS month FROM usage_unit_daily WHERE tool = ${M365_COPILOT_TOOL}
        UNION
        SELECT month FROM m365_funding_month
        EXCEPT
        SELECT day FROM billed_unit_daily WHERE tool = ${M365_COPILOT_TOOL} AND cost_class = 'company-line'
        UNION
        SELECT m::date FROM unnest(${sql.param(recent)}::text[]) AS m
      ) w
      WHERE public.m365_usage_on()
      ON CONFLICT (month, scope) DO UPDATE SET marked_at = statement_timestamp()
      RETURNING 1
    )
    SELECT COUNT(*)::text AS n FROM marked`)
  return Number([...rows][0]?.n ?? 0)
}

function monthWindow(start: string): { from: string; to: string } {
  return { from: start, to: shiftUtcDay(utcMonthEnd(start), 1) }
}

async function rebuildBillMonth(tx: Db, start: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM billed_unit_daily
     WHERE tool <> ${M365_COPILOT_TOOL}
       AND ((grain = 'day' AND day >= ${start}::date AND day < (${start}::date + interval '1 month')::date)
         OR (grain = 'month' AND day = ${start}::date))`)

  // why(invariant): the second arm is OpenAI's, whose rows are what was read, charged or not; an amount it did not price is stored as 0, with complete and unpriced as the bill view has them.
  await tx.execute(sql`
    INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd, complete, unpriced, charged)
    SELECT b.day, 'day', COALESCE(b.product, ${BILLED_OTHER_TOOL}), 'metered', b.region_id, b.cost_owning_unit_id, b.usd, TRUE, 0, TRUE
      FROM (${billRowsSql({ basis: 'charged', held: 'person', provider: UNLISTED_BILL_PROVIDER, window: monthWindow(start), groupBy: ['day', 'product', 'region', 'unit'] })}) b
    UNION ALL
    SELECT o.day, 'day', o.product, 'metered', o.region_id, o.cost_owning_unit_id, COALESCE(o.usd, 0), o.priced, o.unpriced, o.chargeable
      FROM (${billRowsSql({ basis: 'billed', provider: OPENAI_BILL_PROVIDER, window: monthWindow(start), groupBy: ['day', 'product', 'region', 'unit', 'chargeable'] })}) o`)

  await tx.execute(sql`
    INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd, seats)
    SELECT b.month, 'month', b.product, b.cost_class, b.region_id, b.cost_owning_unit_id, b.usd, b.seats
      FROM (${billRowsSql({ basis: 'charged', held: 'pool', window: monthWindow(start), groupBy: ['month', 'product', 'costClass', 'region', 'unit'] })}) b
     WHERE b.usd <> 0 OR COALESCE(b.seats, 0) > 0`)
}

async function rebuildMicrosoftMonth(tx: Db, start: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM billed_unit_daily
     WHERE tool = ${M365_COPILOT_TOOL}
       AND ((grain = 'day' AND day >= ${start}::date AND day < (${start}::date + interval '1 month')::date)
         OR (grain = 'month' AND day = ${start}::date))`)
  const [gate] = [...(await tx.execute<{ on: boolean }>(sql`SELECT public.m365_usage_on() AS on`))]
  if (gate?.on !== true) return

  await tx.execute(sql`
    INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd, credits)
    SELECT a.day, 'day', ${M365_COPILOT_TOOL}, 'indicative', a.region_id, a.cost_owning_unit_id,
           SUM(a.cost_usd), SUM(a.credits)
      FROM usage_unit_daily a
     WHERE a.tool = ${M365_COPILOT_TOOL}
       AND a.day >= ${start}::date AND a.day < (${start}::date + interval '1 month')::date
     GROUP BY a.day, a.region_id, a.cost_owning_unit_id`)

  const funding = [
    ...(await tx.execute<{ funding_class: string; credits: string }>(sql`
      SELECT funding_class, credits::text AS credits FROM m365_funding_month WHERE month = ${start}::date`)),
  ].map((f) => ({
    fundingClass: f.funding_class,
    credits: Number(f.credits),
    charged: (CHARGED_FUNDING_CLASSES as readonly string[]).includes(f.funding_class),
  }))
  if (funding.length === 0) return
  const line = companyChargeback(funding, await livePrices(tx), start.slice(0, 7))
  await tx.execute(sql`
    INSERT INTO billed_unit_daily (day, grain, tool, cost_class, amount_usd, credits, complete)
    VALUES (${start}::date, 'month', ${M365_COPILOT_TOOL}, 'company-line',
            ${(line.usd ?? 0).toFixed(6)}::numeric, ${line.credits.toFixed(4)}::numeric, ${line.usd !== null})`)
}

export type BilledScopeName = 'bill' | 'microsoft'

export async function drainBilledDirty(
  db: Db,
  opts: { maxMonths?: number; deadline?: number } = {},
): Promise<{ rebuilt: { month: string; scope: BilledScopeName }[]; remaining: boolean }> {
  const max = opts.maxMonths ?? MAX_BILLED_MONTHS_PER_RUN
  const rebuilt: { month: string; scope: BilledScopeName }[] = []
  while (rebuilt.length < max && (opts.deadline === undefined || Date.now() < opts.deadline)) {
    const picked = await db.transaction(async (tx) => {
      const row = [
        ...(await tx.execute<{ month: string; scope: BilledScopeName }>(sql`
          DELETE FROM billed_unit_dirty d
           USING (SELECT month, scope FROM billed_unit_dirty ORDER BY month DESC, scope LIMIT 1 FOR UPDATE SKIP LOCKED) p
           WHERE d.month = p.month AND d.scope = p.scope
          RETURNING d.month::text AS month, d.scope`)),
      ][0]
      if (!row) return null
      // why(invariant): a month below the archive floor is rebuilt like any other, because the bill tables are never archived and archived months follow the person (the retention ruling), so the aggregate keeps agreeing with the live bill views.
      if (row.scope === 'bill') await rebuildBillMonth(tx as unknown as Db, row.month)
      else await rebuildMicrosoftMonth(tx as unknown as Db, row.month)
      return row
    })
    if (picked === null) break
    rebuilt.push(picked)
  }
  const [left] = [...(await db.execute<{ any: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM billed_unit_dirty) AS any`))]
  return { rebuilt, remaining: left?.any === true }
}

export interface BilledUnitRollupResult {
  placementMoves: number
  microsoftMarked: number
  coverageDaysRecorded: number
  rebuilt: { month: string; scope: BilledScopeName }[]
  remaining: boolean
}

export async function runBilledUnitRollup(
  db: Db,
  opts: { now: Date; maxMonths?: number; deadline?: number },
): Promise<BilledUnitRollupResult> {
  const placementMoves = await markBilledPlacementMoves(db)
  const microsoftMarked = await markMicrosoftMonths(db, opts.now)
  const coverageDaysRecorded = await recordBilledCoverage(db, opts.now)
  const drained = await drainBilledDirty(db, { maxMonths: opts.maxMonths, deadline: opts.deadline })
  return { placementMoves, microsoftMarked, coverageDaysRecorded, ...drained }
}
