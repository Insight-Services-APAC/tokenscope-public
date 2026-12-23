import { sql, type SQL } from 'drizzle-orm'
import { foldUnread, openaiUnreadByUnitSql, type OpenAiUnread, type UnreadRow } from './openai-unread'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BILL_PROVIDERS, type BillProvider } from '../../../shared/usage/provider-capabilities'
import { BILLED_TOTAL_CLASSES, billedProviderCaseSql, type BilledCostClass } from '../../billed/billed-classes'
import { laneListSql } from '../../../shared/usage/vendor'

type Db = PostgresJsDatabase<Record<string, unknown>>

export type BillBasis = 'billed' | 'charged'

export type BillDim = 'provider' | 'product' | 'unit' | 'region' | 'person' | 'day' | 'month' | 'costClass' | 'chargeable'

export interface BillScope {
  teammateId?: string | SQL
  unitIds?: readonly string[]
  regionId?: string | null
  // why(rbac): a report's own clamp over region_id, cost_owning_unit_id or teammate_id of the bill line, which is aliased u.
  where?: SQL
}

// why(invariant): 'unmatched' is OpenAI's bill less the matched people: no person and no Business Unit, so a read by person leaves it out and a total keeps it.
export type BillHeld = 'person' | 'pool' | 'unmatched'

// why(invariant): every line that is not a monthly pooled sum, for a total of the day-grain bill.
export const NOT_POOLED: readonly BillHeld[] = ['person', 'unmatched']

export interface BillQuery {
  basis: BillBasis
  // why(invariant): days are UTC and the window is half open; a month-grain line sits on its month's first day. null reads all time.
  // why(invariant): `months` counts a line when the first day of its month is in the window, so a month reads whole, as the monthly views did.
  window: { from: string; to: string; months?: boolean } | null
  groupBy: readonly BillDim[]
  scope?: BillScope
  provider?: BillProvider | readonly BillProvider[]
  products?: readonly string[]
  held?: BillHeld | readonly BillHeld[]
  chargeable?: boolean
}

export interface BillRow {
  provider?: BillProvider
  product?: string
  unitId?: string | null
  regionId?: string | null
  teammateId?: string | null
  day?: string
  month?: string
  costClass?: string
  chargeable?: boolean
  usd: number
  // why(invariant): set when the providers priced none of it: the amount is unknown, and `usd` is only its arithmetic zero.
  unknown?: true
  tokens: number
  complete: boolean
  priced: boolean
  unpriced: number
}

const DIMS: Readonly<Record<BillDim, { column: SQL; as: string }>> = {
  provider: { column: sql`u.provider`, as: 'provider' },
  product: { column: sql`u.product`, as: 'product' },
  unit: { column: sql`u.cost_owning_unit_id`, as: 'cost_owning_unit_id' },
  region: { column: sql`u.region_id`, as: 'region_id' },
  person: { column: sql`u.teammate_id`, as: 'teammate_id' },
  day: { column: sql`u.period_date`, as: 'day' },
  month: { column: sql`date_trunc('month', u.period_date::timestamp)::date`, as: 'month' },
  costClass: { column: sql`u.cost_class`, as: 'cost_class' },
  chargeable: { column: sql`u.chargeable`, as: 'chargeable' },
}

function billWhere(q: BillQuery): SQL {
  const s = q.scope ?? {}
  const parts: SQL[] = [q.basis === 'billed' ? sql`u.in_billed` : sql`u.in_charged`]
  if (q.window) {
    const bound = (d: string): SQL =>
      q.window!.months ? sql`(date_trunc('month', ${d}::date - 1) + interval '1 month')::date` : sql`${d}::date`
    parts.push(sql`u.period_date >= ${bound(q.window.from)}`, sql`u.period_date < ${bound(q.window.to)}`)
  }
  if (typeof s.teammateId === 'string') parts.push(sql`u.teammate_id = ${s.teammateId}::uuid`)
  else if (s.teammateId) parts.push(sql`u.teammate_id = ${s.teammateId}`)
  if (s.unitIds) parts.push(sql`u.cost_owning_unit_id = ANY(${sql.param([...s.unitIds])}::uuid[])`)
  if (s.regionId) parts.push(sql`u.region_id = ${s.regionId}::uuid`)
  if (s.where) parts.push(sql`(${s.where})`)
  if (q.provider) parts.push(sql`u.provider IN (${laneListSql([q.provider].flat())})`)
  if (q.products) parts.push(sql`u.product IN (${laneListSql(q.products)})`)
  if (q.held) parts.push(sql`u.held IN (${laneListSql([q.held].flat())})`)
  if (q.chargeable !== undefined) parts.push(q.chargeable ? sql`u.chargeable` : sql`NOT u.chargeable`)
  return sql.join(parts, sql` AND `)
}

// why(invariant): the one bill read, as a fragment so a report can join, page or total it in its own statement. Columns are the groupBy's own (see DIMS), then usd, tokens, seats, complete, priced and unpriced; amounts are unrounded numerics. chargeOf reads the last two, which add up (bool_and and SUM): `priced` is false when a day has no known total, and `unpriced` is the signed count that cancels between a person without a price and that day's remainder (migration 0275). `complete` is false for either and for an unsettled pool, and does not add up.
export function billRowsSql(q: BillQuery): SQL {
  const dims = q.groupBy.map((d) => DIMS[d])
  const cols = dims.map((d) => sql`${d.column} AS ${sql.raw(d.as)}, `)
  // why(invariant): an ungrouped read of no lines is no row, not a row of nulls.
  const group = dims.length
    ? sql`GROUP BY ${sql.raw(dims.map((_, i) => i + 1).join(', '))}`
    : sql`HAVING COUNT(*) > 0`
  return sql`SELECT ${sql.join(cols, sql``)}SUM(u.amount_usd) AS usd, SUM(u.tokens) AS tokens, SUM(u.seats) AS seats, bool_and(u.complete) AND SUM(u.unpriced) = 0 AS complete,
      bool_and(u.complete OR u.held = 'pool') AS priced, SUM(u.unpriced) AS unpriced
    FROM v_bill_line u
    WHERE ${billWhere(q)}
    ${group}`
}

export function billExistsSql(q: Omit<BillQuery, 'groupBy'>): SQL {
  return sql`EXISTS (SELECT 1 FROM v_bill_line u WHERE ${billWhere({ ...q, groupBy: [] })})`
}

export async function spendBilled(db: Db, q: BillQuery): Promise<BillRow[]> {
  const rows = await db.execute<Record<string, string | boolean | null>>(billRowsSql(q))
  return [...rows].map((r) => {
    const out: Record<string, unknown> = {
      usd: Number(r.usd ?? 0),
      tokens: Number(r.tokens ?? 0),
      complete: r.complete === true,
      priced: r.priced === true,
      unpriced: Number(r.unpriced ?? 0),
      ...(r.usd === null ? { unknown: true } : {}),
    }
    const names: Record<string, string> = { cost_owning_unit_id: 'unitId', region_id: 'regionId', teammate_id: 'teammateId', cost_class: 'costClass' }
    for (const d of q.groupBy) {
      const as = DIMS[d].as
      out[names[as] ?? as] = r[as]
    }
    return out as unknown as BillRow
  })
}

export interface BilledUnitDay {
  day: string
  grain: 'day' | 'month'
  provider: Exclude<BillProvider, 'microsoft'>
  costClass: BilledCostClass
  usd: number
  seats: number
  complete: boolean
}

interface BilledUnitDayRow {
  day: string
  grain: 'day' | 'month'
  provider: BilledUnitDay['provider']
  cost_class: BilledCostClass
  usd: string
  seats: number
  complete: boolean
}

// why(rbac): one Business Unit's own rows from the pre-computed rollup, and the days its OpenAI bill was not read for; the caller has already resolved that the reader may see this unit.
// why(perf): both in one statement, because the unit's forecast is held to eight.
export async function billedUnitDays(
  db: Db,
  unitId: string,
  window: { from: string; to: string; today: string },
): Promise<{ days: BilledUnitDay[]; unread: OpenAiUnread | null }> {
  const [row] = await db.execute<{ days: BilledUnitDayRow[] | null; unread: UnreadRow[] | null }>(sql`
    SELECT (SELECT jsonb_agg(d ORDER BY d.day, d.grain, d.provider, d.cost_class) FROM (
             SELECT b.day::text AS day, b.grain,
                    ${billedProviderCaseSql(sql`b.tool`)} AS provider,
                    b.cost_class, SUM(b.amount_usd)::text AS usd, COALESCE(SUM(b.seats), 0)::int AS seats, bool_and(b.complete) AND SUM(b.unpriced) = 0 AS complete
               FROM billed_unit_daily b
              WHERE b.cost_owning_unit_id = ${unitId}::uuid
                AND b.day >= ${window.from}::date AND b.day < ${window.to}::date
                AND b.cost_class = ANY(${sql.param([...BILLED_TOTAL_CLASSES])}::text[])
                AND b.tool NOT IN (${laneListSql(BILL_PROVIDERS.microsoft.products)})
              GROUP BY 1, 2, 3, 4) d) AS days,
           (SELECT jsonb_agg(u) FROM (${openaiUnreadByUnitSql(window, [unitId])}) u) AS unread`)
  return {
    days: (row?.days ?? []).map((r) => ({ day: r.day, grain: r.grain, provider: r.provider, costClass: r.cost_class, usd: Number(r.usd), seats: r.seats, complete: r.complete })),
    unread: foldUnread(row?.unread ?? []),
  }
}
