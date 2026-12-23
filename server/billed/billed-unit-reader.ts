import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import {
  BILLED_TOTAL_CLASSES,
  providerOfBilledTool,
  providerPredicate,
  type BilledCostClass,
  type BilledProvider,
} from './billed-classes'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface BilledWindow {
  from: string
  to: string
}

export type BilledScope =
  | { kind: 'platform' }
  | { kind: 'region'; regionId: string }
  | { kind: 'units'; unitIds: string[] }

export interface BilledUnitRow {
  unitId: string | null
  tool: string
  provider: BilledProvider
  costClass: BilledCostClass
  grain: 'day' | 'month'
  amountUsd: number
  credits: number
  seats: number | null
  complete: boolean
  // why(invariant): added up with complete, as chargeOf does: a sum over units is exact when it is 0.
  unpriced: number
  charged: boolean
}

export interface BilledTotal {
  billedUsd: number
  meteredUsd: number
  seatUsd: number
  unclassifiedUsd: number
}

// why(rbac): scope is written into the SQL because RLS does not execute for the app connection.
function scopePredicate(scope: BilledScope): SQL {
  if (scope.kind === 'platform') return sql`TRUE`
  if (scope.kind === 'region') return sql`b.region_id = ${scope.regionId}::uuid`
  return sql`b.cost_owning_unit_id = ANY(${sql.param(scope.unitIds)}::uuid[])`
}

const windowPredicate = (w: BilledWindow): SQL => sql`b.day >= ${w.from}::date AND b.day < ${w.to}::date`

// why(rbac): Microsoft rows are readable only while the m365-copilot switch is on.
const microsoftGate = sql`(b.tool <> ${M365_COPILOT_TOOL} OR public.m365_usage_visible())`

function classList(classes: readonly BilledCostClass[]): SQL {
  // bounded-by: BILLED_CLASSES
  return sql.join(
    classes.map((c) => sql`${c}`),
    sql`, `,
  )
}

export async function billedByUnit(
  db: Db,
  window: BilledWindow,
  scope: BilledScope,
  opts: { classes?: readonly BilledCostClass[] } = {},
): Promise<BilledUnitRow[]> {
  const classes = opts.classes ?? BILLED_TOTAL_CLASSES
  const rows = await db.execute<{
    unit_id: string | null
    tool: string
    cost_class: BilledCostClass
    grain: 'day' | 'month'
    usd: string
    credits: string
    seats: string | null
    complete: boolean
    unpriced: string
    charged: boolean
  }>(sql`
    SELECT b.cost_owning_unit_id::text AS unit_id, b.tool, b.cost_class, b.grain, b.charged,
           SUM(b.amount_usd)::text AS usd, SUM(b.credits)::text AS credits,
           SUM(b.seats)::text AS seats, bool_and(b.complete) AS complete, SUM(b.unpriced)::text AS unpriced
      FROM billed_unit_daily b
     WHERE ${windowPredicate(window)}
       AND ${scopePredicate(scope)}
       AND b.cost_class IN (${classList(classes)})
       AND ${microsoftGate}
     GROUP BY b.cost_owning_unit_id, b.tool, b.cost_class, b.grain, b.charged
     ORDER BY unit_id NULLS LAST, b.tool, b.cost_class`)
  return [...rows].map((r) => ({
    unitId: r.unit_id,
    tool: r.tool,
    provider: providerOfBilledTool(r.tool),
    costClass: r.cost_class,
    grain: r.grain,
    amountUsd: Number(r.usd),
    credits: Number(r.credits),
    seats: r.seats === null ? null : Number(r.seats),
    complete: r.complete,
    unpriced: Number(r.unpriced),
    charged: r.charged,
  }))
}

export async function billedTotal(
  db: Db,
  window: BilledWindow,
  provider: BilledProvider | null,
  scope: BilledScope = { kind: 'platform' },
): Promise<BilledTotal> {
  const [row] = [
    ...(await db.execute<{ metered: string; seat: string; unclassified: string }>(sql`
      SELECT COALESCE(SUM(b.amount_usd) FILTER (WHERE b.cost_class = 'metered'), 0)::text AS metered,
             COALESCE(SUM(b.amount_usd) FILTER (WHERE b.cost_class = 'seat'), 0)::text AS seat,
             COALESCE(SUM(b.amount_usd) FILTER (WHERE b.cost_class = 'unclassified'), 0)::text AS unclassified
        FROM billed_unit_daily b
       WHERE ${windowPredicate(window)}
         AND ${scopePredicate(scope)}
         AND b.cost_class IN (${classList(BILLED_TOTAL_CLASSES)})
         AND ${provider === null ? sql`TRUE` : providerPredicate(provider, sql`b.tool`)}`)),
  ]
  const metered = Number(row?.metered ?? 0)
  const seat = Number(row?.seat ?? 0)
  const unclassified = Number(row?.unclassified ?? 0)
  return { billedUsd: metered + seat + unclassified, meteredUsd: metered, seatUsd: seat, unclassifiedUsd: unclassified }
}

export async function billedPartialMonths(db: Db, window: BilledWindow, scope: BilledScope): Promise<string[]> {
  const rows = await db.execute<{ month: string }>(sql`
    SELECT DISTINCT b.day::text AS month
      FROM billed_unit_daily b
     WHERE b.grain = 'month'
       AND b.cost_class IN (${classList(BILLED_TOTAL_CLASSES)})
       AND ${scopePredicate(scope)}
       AND (b.day + interval '1 month')::date > ${window.from}::date
       AND b.day < ${window.to}::date
       AND (b.day < ${window.from}::date OR (b.day + interval '1 month')::date > ${window.to}::date)
     ORDER BY 1`)
  return [...rows].map((r) => r.month)
}

export interface MicrosoftSigned {
  month: string
  companyLineUsd: number | null
  unitIndicativeUsd: number
  signedUsd: number | null
  unallocatedUsd: number | null
  fundingCaughtUp: boolean | null
  incomplete: boolean
}

export async function microsoftSigned(db: Db, month: string): Promise<MicrosoftSigned | null> {
  const first = `${month.slice(0, 7)}-01`
  const [row] = [
    ...(await db.execute<{ line: string | null; complete: boolean | null; units: string }>(sql`
      SELECT (SELECT b.amount_usd::text FROM billed_unit_daily b
               WHERE b.tool = ${M365_COPILOT_TOOL} AND b.cost_class = 'company-line' AND b.day = ${first}::date
               LIMIT 1) AS line,
             (SELECT b.complete FROM billed_unit_daily b
               WHERE b.tool = ${M365_COPILOT_TOOL} AND b.cost_class = 'company-line' AND b.day = ${first}::date
               LIMIT 1) AS complete,
             COALESCE((SELECT SUM(b.amount_usd) FROM billed_unit_daily b
               WHERE b.tool = ${M365_COPILOT_TOOL} AND b.cost_class = 'indicative'
                 AND b.cost_owning_unit_id IS NOT NULL
                 AND b.day >= ${first}::date AND b.day < (${first}::date + interval '1 month')::date), 0)::text AS units
       WHERE public.m365_usage_visible()`)),
  ]
  if (!row) return null
  const incomplete = row.line === null || row.complete !== true
  const line = incomplete ? null : Number(row.line)
  const units = Number(row.units)
  const signed = line === null ? null : line - units
  return {
    month: first,
    companyLineUsd: line,
    unitIndicativeUsd: units,
    signedUsd: signed,
    unallocatedUsd: signed === null ? null : Math.max(0, signed),
    fundingCaughtUp: signed === null ? null : signed >= 0,
    incomplete,
  }
}
