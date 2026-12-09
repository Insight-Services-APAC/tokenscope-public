import { sql } from 'drizzle-orm'
import { settledArm, splitBounds, type RollupGate } from './rollup-gate'
import { liveRows } from './me-live-copy'
import { assignedOnlySql } from './assigned-only'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { SpendLens } from '../../shared/usage/lens'
import type { SpendWindow } from './complete-spend'
import { PROVIDER_ARCHIVE_FLOOR_SQL, providerRetentionMonths } from './provider-retention'
import { clipToDetailFloor } from '../../shared/reports/provider-detail-floor'
import { rollupLive, liveOf } from './m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

// why(invariant): with no rollup gate the live view reads the lane, which holds nothing below the archive floor, so the days below it come from the rollup, which keeps the person's days (archived months follow the person, ruling on issue 699, question 1).
const FLOOR_TS = sql`((${PROVIDER_ARCHIVE_FLOOR_SQL})::timestamp AT TIME ZONE 'UTC')`
// why(invariant): below the floor only whole UTC days exist, so the rollup arm takes the days that lie wholly inside the window (a partial first or last day is left out, never counted whole), and a window that starts or ends mid-day therefore gives a figure for fewer days there.
const dayOf = (iso: string): string => new Date(iso).toISOString().slice(0, 10)
const firstWholeDay = (iso: string): string => {
  const d = new Date(iso)
  if (d.getTime() % 86_400_000 !== 0) d.setTime(d.getTime() - (d.getTime() % 86_400_000) + 86_400_000)
  return d.toISOString().slice(0, 10)
}

export interface TeammateWindowDaily {
  days: Array<{ day: string; costUsd: number; tokens: number }>
  totalUsd: number
  tokens: number
  activeDays: number
  frontierDay: string | null
}

export async function teammateWindowDaily(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null = null,
): Promise<TeammateWindowDaily> {
  const b = gate ? splitBounds(gate, window) : null
  const source = gate && b
    ? sql`
        SELECT day, SUM(cost_usd) AS cost_usd, SUM(tokens) AS tokens FROM (
          ${settledArm(b, sql`SELECT r.day::text AS day, r.cost_usd, r.tokens
            FROM ${rollupLive} r
           WHERE r.teammate_id = ${teammateId}::uuid
             AND r.day >= ${b.rollupFrom}::date
             AND r.day <= ${b.rollupTo}::date`)}
          SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day, u.cost_usd, u.tokens
            FROM ${liveRows(gate, teammateId, b.liveFrom, window.endIso)} u
           WHERE u.teammate_id = ${teammateId}::uuid
             AND u.ts_event >= ${b.liveFrom}::timestamptz
             AND u.ts_event <  ${window.endIso}::timestamptz
        ) parts GROUP BY day`
    : sql`
        SELECT day, SUM(cost_usd) AS cost_usd, SUM(tokens) AS tokens FROM (
          SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day, u.cost_usd, u.tokens
            FROM ${liveOf('v_resolved_usage')} u
           WHERE u.teammate_id = ${teammateId}::uuid
             AND u.ts_event >= ${window.startIso}::timestamptz
             AND u.ts_event <  ${window.endIso}::timestamptz
             AND u.ts_event >= ${FLOOR_TS}
          UNION ALL
          SELECT r.day::text AS day, r.cost_usd, r.tokens
            FROM ${rollupLive} r
           WHERE r.teammate_id = ${teammateId}::uuid
             AND r.day >= ${firstWholeDay(window.startIso)}::date
             AND r.day <  ${dayOf(window.endIso)}::date
             AND r.day <  ${PROVIDER_ARCHIVE_FLOOR_SQL}
        ) parts GROUP BY day`

  const rows = await tx.execute<{ day: string; cost_usd: string; tokens: string }>(sql`
    SELECT day,
           COALESCE(cost_usd, 0)::text AS cost_usd,
           COALESCE(tokens, 0)::text AS tokens
      FROM (${source}) s
     ORDER BY day
  `)
  const days = [...rows].map((r) => ({
    day: r.day,
    costUsd: Number(r.cost_usd),
    tokens: Number(r.tokens),
  }))
  return {
    days,
    totalUsd: days.reduce((a, d) => a + d.costUsd, 0),
    tokens: days.reduce((a, d) => a + d.tokens, 0),
    activeDays: days.length,
    frontierDay: days.length ? days[days.length - 1]!.day : null,
  }
}

export interface TeammateWindowProject {
  projectId: string
  code: string
  displayName: string
  mineUsd: number
  isMember: boolean
  assignedOnly: boolean
}

export async function teammateWindowProjects(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null = null,
): Promise<TeammateWindowProject[]> {
  const b = gate ? splitBounds(gate, window) : null
  const spend = gate && b
    ? sql`
        SELECT project_id, SUM(cost_usd) AS cost_usd FROM (
          ${settledArm(b, sql`SELECT r.project_id, r.cost_usd
            FROM ${rollupLive} r
           WHERE r.teammate_id = ${teammateId}::uuid
             AND r.project_id IS NOT NULL
             AND r.day >= ${b.rollupFrom}::date
             AND r.day <= ${b.rollupTo}::date`)}
          SELECT u.project_id, u.cost_usd
            FROM ${liveRows(gate, teammateId, b.liveFrom, window.endIso)} u
           WHERE u.teammate_id = ${teammateId}::uuid
             -- lane-project-ok: one person's rows, which the person filter already bounds
             AND u.project_id IS NOT NULL
             AND u.ts_event >= ${b.liveFrom}::timestamptz
             AND u.ts_event <  ${window.endIso}::timestamptz
        ) parts GROUP BY project_id`
    : sql`
        SELECT project_id, SUM(cost_usd) AS cost_usd FROM (
          SELECT u.project_id, u.cost_usd
            FROM ${liveOf('v_resolved_usage')} u
           WHERE u.teammate_id = ${teammateId}::uuid
             -- lane-project-ok: one person's rows, which the person filter already bounds
             AND u.project_id IS NOT NULL
             AND u.ts_event >= ${window.startIso}::timestamptz
             AND u.ts_event <  ${window.endIso}::timestamptz
             AND u.ts_event >= ${FLOOR_TS}
          UNION ALL
          SELECT r.project_id, r.cost_usd
            FROM ${rollupLive} r
           WHERE r.teammate_id = ${teammateId}::uuid
             AND r.project_id IS NOT NULL
             AND r.day >= ${firstWholeDay(window.startIso)}::date
             AND r.day <  ${dayOf(window.endIso)}::date
             AND r.day <  ${PROVIDER_ARCHIVE_FLOOR_SQL}
        ) parts GROUP BY project_id`

  const rows = await tx.execute<{
    project_id: string
    code: string
    display_name: string
    mine_usd: string
    is_member: boolean
    assigned_only: boolean
  }>(sql`
    SELECT s.project_id::text AS project_id,
           p.code, p.display_name,
           COALESCE(s.cost_usd, 0)::text AS mine_usd,
           EXISTS (
             SELECT 1 FROM project_assignment pa
              WHERE pa.project_id = s.project_id
                AND pa.teammate_id = ${teammateId}::uuid
                AND pa.effective @> now()
           ) AS is_member,
           ${assignedOnlySql(teammateId, sql`s.project_id`)} AS assigned_only
      FROM (${spend}) s
      JOIN project p ON p.id = s.project_id
     ORDER BY s.cost_usd DESC, p.code
  `)
  return [...rows].map((r) => ({
    projectId: r.project_id,
    code: r.code,
    displayName: r.display_name,
    mineUsd: Number(r.mine_usd),
    isMember: r.is_member === true,
    assignedOnly: r.assigned_only === true,
  }))
}

export async function teammateWindowDailyForProjects(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  projectIds: readonly string[],
  gate: RollupGate | null = null,
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map()
  const ids = sql`ANY(ARRAY[${sql.join(
    projectIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}])`
  const b = gate ? splitBounds(gate, window) : null
  const parts = gate && b
    ? sql`
        ${settledArm(b, sql`SELECT r.day::text AS day, r.cost_usd
          FROM ${rollupLive} r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND r.project_id = ${ids}
           AND r.day >= ${b.rollupFrom}::date
           AND r.day <= ${b.rollupTo}::date`)}
        SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day, u.cost_usd
          FROM ${liveRows(gate, teammateId, b.liveFrom, window.endIso)} u
         WHERE u.teammate_id = ${teammateId}::uuid
           -- lane-project-ok: one person's rows, which the person filter already bounds
           AND u.project_id = ${ids}
           AND u.ts_event >= ${b.liveFrom}::timestamptz
           AND u.ts_event <  ${window.endIso}::timestamptz`
    : sql`
        SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day, u.cost_usd
          FROM ${liveOf('v_resolved_usage')} u
         WHERE u.teammate_id = ${teammateId}::uuid
           -- lane-project-ok: one person's rows, which the person filter already bounds
           AND u.project_id = ${ids}
           AND u.ts_event >= ${window.startIso}::timestamptz
           AND u.ts_event <  ${window.endIso}::timestamptz
           AND u.ts_event >= ${FLOOR_TS}
        UNION ALL
        SELECT r.day::text AS day, r.cost_usd
          FROM ${rollupLive} r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND r.project_id = ${ids}
           AND r.day >= ${firstWholeDay(window.startIso)}::date
           AND r.day <  ${dayOf(window.endIso)}::date
           AND r.day <  ${PROVIDER_ARCHIVE_FLOOR_SQL}`

  const rows = await tx.execute<{ day: string; cost_usd: string }>(sql`
    SELECT day, COALESCE(SUM(cost_usd), 0)::text AS cost_usd
      FROM (${parts}) p
     GROUP BY day
  `)
  return new Map([...rows].map((r) => [r.day, Number(r.cost_usd)]))
}

export interface TeammateWindowChargeable {
  days: Array<{ day: string; usd: number }>
  totalUsd: number
}

export async function teammateWindowChargeable(
  tx: Tx,
  teammateId: string,
  dayBounds: { from: string; to: string },
): Promise<TeammateWindowChargeable> {
  const rows = await tx.execute<{ day: string; usd: string }>(sql`
    SELECT period_date::text AS day, COALESCE(SUM(bill_usd), 0)::text AS usd
      FROM v_finance_bill_chargeback
     WHERE teammate_id = ${teammateId}::uuid
       AND period_date >= ${dayBounds.from}::date
       AND period_date <= ${dayBounds.to}::date
     GROUP BY 1 ORDER BY 1
  `)
  const days = [...rows].map((r) => ({ day: r.day, usd: Number(r.usd) }))
  return { days, totalUsd: days.reduce((a, d) => a + d.usd, 0) }
}

export interface TeammateClaudeWindow {
  activeDays: number
  webSearches: number | null
  webSearchesNote: string | null
  surfaces: Array<{ tool: string; usd: number }>
}

export async function teammateClaudeWindow(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  dayBounds: { from: string; to: string },
  gate: RollupGate | null = null,
): Promise<TeammateClaudeWindow> {
  const b = gate ? splitBounds(gate, window) : null
  const claudeParts = gate && b
    ? sql`
        ${settledArm(b, sql`SELECT r.day::text AS day, r.tool, r.cost_usd
          FROM ${rollupLive} r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND r.tool LIKE 'claude%'
           AND r.day >= ${b.rollupFrom}::date
           AND r.day <= ${b.rollupTo}::date`)}
        SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day, u.tool, u.cost_usd
          FROM ${liveRows(gate, teammateId, b.liveFrom, window.endIso)} u
         WHERE u.teammate_id = ${teammateId}::uuid
           AND u.tool LIKE 'claude%'
           AND u.ts_event >= ${b.liveFrom}::timestamptz
           AND u.ts_event <  ${window.endIso}::timestamptz`
    : sql`
        SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day, u.tool, u.cost_usd
          FROM ${liveOf('v_resolved_usage')} u
         WHERE u.teammate_id = ${teammateId}::uuid
           AND u.tool LIKE 'claude%'
           AND u.ts_event >= ${window.startIso}::timestamptz
           AND u.ts_event <  ${window.endIso}::timestamptz
           AND u.ts_event >= ${FLOOR_TS}
        UNION ALL
        SELECT r.day::text AS day, r.tool, r.cost_usd
          FROM ${rollupLive} r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND r.tool LIKE 'claude%'
           AND r.day >= ${firstWholeDay(window.startIso)}::date
           AND r.day <  ${dayOf(window.endIso)}::date
           AND r.day <  ${PROVIDER_ARCHIVE_FLOOR_SQL}`

  const [surfaceRows, searchRows] = await Promise.all([
    // why(perf): one scan gives each surface and the distinct days over all of them (the empty grouping set), so the rows are read once
    tx.execute<{ tool: string | null; usd: string; days: string; whole: boolean }>(sql`
      SELECT c.tool,
             COALESCE(SUM(c.cost_usd), 0)::text AS usd,
             COUNT(DISTINCT c.day)::text AS days,
             (GROUPING(c.tool) = 1) AS whole
        FROM (${claudeParts}) c
       GROUP BY GROUPING SETS ((c.tool), ())
       ORDER BY GROUPING(c.tool), SUM(c.cost_usd) DESC
    `),
    tx.execute<{ n: string; floor: string | null }>(sql`
      SELECT COALESCE(SUM(web_search_requests), 0)::text AS n,
             (SELECT archived_through::text FROM provider_usage_archive_state WHERE id = 'singleton') AS floor
        FROM provider_usage_fact
       WHERE teammate_id = ${teammateId}::uuid
         AND provider = 'anthropic'
         AND date >= ${dayBounds.from}::date
         AND date <= ${dayBounds.to}::date
         -- why(invariant): the lane holds nothing below the archive floor, so the count stops there instead of mixing a retired month's zero with a kept month's figure (read in the same statement as the rows).
         AND date >= COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date)
    `),
  ])
  const surfaces = [...surfaceRows].filter((r) => !r.whole).map((r) => ({ tool: r.tool!, usd: Number(r.usd) }))
  const allDays = [...surfaceRows].find((r) => r.whole)?.days
  const detail = clipToDetailFloor(dayBounds.from, dayBounds.to, [...searchRows][0]?.floor ?? null, providerRetentionMonths())
  // why(invariant): a range reaching below the archive floor says the count is not kept (null with the note), never a zero or the kept part alone.
  return {
    activeDays: Number(allDays ?? 0),
    webSearches: detail.detailNote === null ? Number([...searchRows][0]?.n ?? 0) : null,
    webSearchesNote: detail.detailNote,
    surfaces,
  }
}

export const DELTA_TOO_EARLY = 'too early to compare'
export const DELTA_CUSTOM_RANGE = 'month-on-month shows only under a month window'

export const DELTA_MIN_ELAPSED_DAYS = 3

export interface MeHeroTileWire {
  key: 'attributed' | 'chargeable' | 'budgeted' | 'quota' | 'active_days'
  value_usd?: string
  count?: number
  delta_pct?: number | null
  delta_abs?: number | null
  delta_empty_reason?: string | null
  spark?: number[]
  budgeted_share_pct?: number | null
  no_budget_usd?: string
  untagged_usd?: string
  assigned_usd?: string
  days_so_far?: number
  quota_basis?: 'window-month' | 'not-current-month' | 'custom-range'
}

export interface MeHeroWindowWire {
  from: string
  to: string
  is_month: boolean
  month: string | null
  days_elapsed: number | null
  days_in_month: number | null
  spark_partial: boolean
}

export interface MeHeroTilesInput {
  lane: SpendLens
  window: MeHeroWindowWire
  current: TeammateWindowDaily
  previous: TeammateWindowDaily | null
  budgetedUsd: number
  noBudgetUsd: number
  untaggedUsd: number
  assignedUsd?: number
  prevBudgetedUsd: number | null
  sparkAxis: string[]
  budgetedByDay: Map<string, number>
  chargeable?: { totalUsd: number; byDay: Map<string, number>; prevTotalUsd: number | null }
  quotaBasis: 'window-month' | 'not-current-month' | 'custom-range'
}

function pctDelta(cur: number, prev: number | null): number | null {
  if (prev == null || prev <= 0) return null
  return Number(((cur - prev) / prev).toFixed(4))
}

export function dayAxis(from: string, to: string): string[] {
  const out: string[] = []
  let t = Date.parse(`${from}T00:00:00.000Z`)
  const end = Date.parse(`${to}T00:00:00.000Z`)
  while (Number.isFinite(t) && Number.isFinite(end) && t <= end) {
    out.push(new Date(t).toISOString().slice(0, 10))
    t += 86_400_000
  }
  return out
}

export function buildMeHeroTiles(input: MeHeroTilesInput): MeHeroTileWire[] {
  const { lane, window, current, previous } = input
  const monthDelta = (cur: number, prev: number | null): Pick<MeHeroTileWire, 'delta_pct' | 'delta_empty_reason'> => {
    if (!window.is_month) return { delta_pct: null, delta_empty_reason: DELTA_CUSTOM_RANGE }
    if ((window.days_elapsed ?? 0) < DELTA_MIN_ELAPSED_DAYS || previous == null) {
      return { delta_pct: null, delta_empty_reason: DELTA_TOO_EARLY }
    }
    const d = pctDelta(cur, prev)
    return d == null
      ? { delta_pct: null, delta_empty_reason: DELTA_TOO_EARLY }
      : { delta_pct: d, delta_empty_reason: null }
  }

  const byDay = new Map(current.days.map((d) => [d.day, d]))
  const spark = (pick: (day: string) => number): number[] => input.sparkAxis.map(pick)
  const attributedSpark = spark((d) => byDay.get(d)?.costUsd ?? 0)
  const tokensSpark = spark((d) => byDay.get(d)?.tokens ?? 0)
  const budgetedSpark = spark((d) => input.budgetedByDay.get(d) ?? 0)

  const attributed: MeHeroTileWire = {
    key: 'attributed',
    value_usd: current.totalUsd.toFixed(2),
    ...monthDelta(current.totalUsd, previous?.totalUsd ?? null),
    spark: attributedSpark,
  }

  const budgeted: MeHeroTileWire = {
    key: 'budgeted',
    value_usd: input.budgetedUsd.toFixed(2),
    budgeted_share_pct:
      current.totalUsd > 0 ? Number((input.budgetedUsd / current.totalUsd).toFixed(4)) : null,
    no_budget_usd: input.noBudgetUsd.toFixed(2),
    untagged_usd: input.untaggedUsd.toFixed(2),
    ...((input.assignedUsd ?? 0) > 0 ? { assigned_usd: input.assignedUsd!.toFixed(2) } : {}),
    ...monthDelta(input.budgetedUsd, input.prevBudgetedUsd),
    spark: budgetedSpark,
  }

  const quota: MeHeroTileWire = { key: 'quota', quota_basis: input.quotaBasis }

  const activeDaysDelta = ((): Pick<MeHeroTileWire, 'delta_abs' | 'delta_empty_reason'> => {
    if (!window.is_month) return { delta_abs: null, delta_empty_reason: DELTA_CUSTOM_RANGE }
    if ((window.days_elapsed ?? 0) < DELTA_MIN_ELAPSED_DAYS || previous == null) {
      return { delta_abs: null, delta_empty_reason: DELTA_TOO_EARLY }
    }
    if (previous.totalUsd <= 0 && previous.activeDays === 0) {
      return { delta_abs: null, delta_empty_reason: DELTA_TOO_EARLY }
    }
    return { delta_abs: current.activeDays - previous.activeDays, delta_empty_reason: null }
  })()

  const activeDays: MeHeroTileWire = {
    key: 'active_days',
    count: current.activeDays,
    days_so_far: input.sparkAxis.length,
    ...activeDaysDelta,
    spark: tokensSpark,
  }

  if (lane === 'chargeback') {
    const c = input.chargeable ?? { totalUsd: 0, byDay: new Map<string, number>(), prevTotalUsd: null }
    const chargeable: MeHeroTileWire = {
      key: 'chargeable',
      value_usd: c.totalUsd.toFixed(2),
      ...monthDelta(c.totalUsd, c.prevTotalUsd),
      spark: spark((d) => c.byDay.get(d) ?? 0),
    }
    return [chargeable, attributed, quota, activeDays]
  }
  return [attributed, budgeted, quota, activeDays]
}
