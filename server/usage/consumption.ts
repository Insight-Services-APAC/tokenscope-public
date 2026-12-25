import { sql } from 'drizzle-orm'
import { disownedLedgerCellsSql } from './corroborated-otel'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { activeProjectPredicate } from '../db/project-predicates'
import { cacheStats, pivotByModel, pivotByTokenType, type BreakdownCell } from './breakdowns'
import type { CacheStats, ModelSpend, TokenTypeSpend } from '../../shared/schemas/usage'
import { classifyQuerySource } from '../../shared/usage/query-source'
import type { InsightCell } from './insights'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { rateCardToolsSql } from '../../shared/usage/provider-capabilities'
import { poolRowsOfWindow } from '../projects/pool-month'
import { projectLastDaySql } from '../projects/end-date'
import type { IsoWindow } from '../utils/period'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { projectUnpricedSql } from './spend/unpriced'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type AggScope = 'teammate' | 'project'

export interface DaySpend {
  day: string
  cost_usd: string
  tokens: number
}

export interface ModelDaySpend {
  day: string
  model: string
  cost_usd: string
}

interface ModelSeriesRow extends Record<string, unknown> {
  day: string
  model: string
  cost_usd: string
}

export async function fetchModelSeries(
  tx: Tx,
  scope: AggScope,
  scopeId: string,
  windowDays: number,
): Promise<ModelDaySpend[]> {
  const rows = await tx.execute<ModelSeriesRow>(sql`
    SELECT (period_start AT TIME ZONE 'UTC')::date::text AS day,
           model,
           SUM(total_cost_usd)::text AS cost_usd
    FROM attribution_aggregate
    WHERE scope_type = ${scope} AND scope_id = ${scopeId}::uuid
      AND period_kind = 'day'
      AND period_start >= (now() - make_interval(days => ${windowDays}))
    GROUP BY 1, model ORDER BY 1
  `)
  return [...rows].map((r) => ({
    day: r.day,
    model: r.model,
    cost_usd: Number(r.cost_usd).toFixed(2),
  }))
}

export interface WindowTotals {
  cost_usd: number
  tokens: number
  advisory_cost_usd: number
  // why(invariant): the aggregate holds no price count, so a rate-card tool's cell with tokens and no dollars is what tells that some usage has no price.
  unpriced: boolean
  by_model: ModelSpend[]
  by_token_type: TokenTypeSpend[]
  cache: CacheStats
  aux: {
    main_tokens: number
    aux_tokens: number
    unknown_tokens: number
    aux_cost_usd: string
    aux_share: number | null
  }
}

interface WindowRow extends Record<string, unknown> {
  model: string
  token_type: string
  query_source: string | null
  tokens: string
  cost_usd: string
  advisory_cost_usd: string
}

export async function fetchWindowTotals(
  tx: Tx,
  scope: AggScope,
  scopeId: string,
  windowDays: number,
  // why(invariant): a person's page leaves out a session they disowned, so the part of its spend that is only indicative is taken out here too; the aggregate has no session dimension.
  opts: { disownedUpTo?: ServerClock } = {},
): Promise<WindowTotals> {
  const upTo = opts.disownedUpTo
  const disownedP = upTo
    ? tx.execute<{ usd: string }>(sql`SELECT COALESCE(SUM(d.cost_usd), 0)::text AS usd FROM (${disownedLedgerCellsSql(
        scopeId, { startIso: `${shiftUtcDay(upTo.today, 1 - windowDays)}T00:00:00.000Z`, endIso: upTo.now }, 'tier-2',
      )}) d`)
    : Promise.resolve([])
  const rowsP = tx.execute<WindowRow & { unpriced: boolean }>(sql`
    SELECT model, token_type, query_source,
           SUM(total_tokens)::text AS tokens,
           SUM(total_cost_usd)::text AS cost_usd,
           SUM(advisory_cost_usd)::text AS advisory_cost_usd,
           COALESCE(BOOL_OR(tool IN (${rateCardToolsSql()}) AND total_tokens > 0 AND total_cost_usd = 0), FALSE) AS unpriced
    FROM attribution_aggregate
    WHERE scope_type = ${scope} AND scope_id = ${scopeId}::uuid
      AND period_kind = 'day'
      AND period_start >= (now() - make_interval(days => ${windowDays}))
    GROUP BY model, token_type, query_source
  `)
  const [rows, disowned] = await Promise.all([rowsP, disownedP])
  const cells: BreakdownCell[] = []
  let cost = 0
  let tokens = 0
  let advisory = 0
  let mainTokens = 0
  let auxTokens = 0
  let unknownTokens = 0
  let auxCost = 0
  let unpriced = false
  for (const r of [...rows]) {
    const c = Number(r.cost_usd)
    const t = Number(r.tokens)
    cost += c
    tokens += t
    advisory += Number(r.advisory_cost_usd)
    unpriced ||= r.unpriced === true
    // why(provider): Claude Code never sends the literal 'main'; classify the raw wire token, never compare it
    const lane = classifyQuerySource(r.query_source)
    if (lane === 'unknown') unknownTokens += t
    else if (lane === 'main') mainTokens += t
    else {
      auxTokens += t
      auxCost += c
    }
    cells.push({
      conversation_id: '',
      model: r.model,
      token_type: r.token_type,
      tokens: t,
      cost_usd: c,
      tier2_cost_usd: Number(r.advisory_cost_usd),
      lane_priced: null,
    })
  }
  const knownLanes = mainTokens + auxTokens
  return {
    cost_usd: cost,
    tokens,
    advisory_cost_usd: Math.max(0, advisory - Number([...disowned][0]?.usd ?? 0)),
    unpriced,
    by_model: pivotByModel(cells),
    by_token_type: pivotByTokenType(cells),
    cache: cacheStats(cells),
    aux: {
      main_tokens: mainTokens,
      aux_tokens: auxTokens,
      unknown_tokens: unknownTokens,
      aux_cost_usd: auxCost.toFixed(2),
      aux_share: knownLanes > 0 ? Number((auxTokens / knownLanes).toFixed(4)) : null,
    },
  }
}

export async function fetchInsightCellsFromWindow(
  tx: Tx,
  teammateId: string,
  window: { startIso: string; endIso: string },
): Promise<InsightCell[]> {
  // why(invariant): a session the person disowned (open api-uncorroborated quarantine) is out of their totals, so it is taken out of the habit cells too; the aggregate has no session dimension, so its ledger rows are subtracted.
  // why(invariant): each cell keeps the tool that produced it, so Copilot and Codex spend is never read as Claude Code, and a disowned session is taken out of the cells of its own tool.
  const rows = await tx.execute<WindowRow & { day: string; tool: string }>(sql`
    WITH agg AS (
      SELECT (period_start AT TIME ZONE 'UTC')::date::text AS day,
             COALESCE(tool, 'claude-code') AS tool, model, token_type, query_source,
             SUM(total_tokens) AS tokens,
             SUM(total_cost_usd) AS cost_usd
      FROM attribution_aggregate
      WHERE scope_type = 'teammate' AND scope_id = ${teammateId}::uuid
        AND period_kind = 'day'
        AND period_start >= ${window.startIso}::timestamptz
        AND period_start <  ${window.endIso}::timestamptz
      GROUP BY 1, 2, model, token_type, query_source
    ), disowned AS (
      ${disownedLedgerCellsSql(teammateId, window)}
    )
    SELECT a.day, a.tool, a.model, a.token_type, a.query_source,
           GREATEST(a.tokens - COALESCE(d.tokens, 0), 0)::text AS tokens,
           GREATEST(a.cost_usd - COALESCE(d.cost_usd, 0), 0)::text AS cost_usd
    FROM agg a
    LEFT JOIN disowned d
      ON d.tool = a.tool
     AND d.day = a.day AND d.model = a.model AND d.token_type = a.token_type
     AND d.query_source IS NOT DISTINCT FROM a.query_source
  `)
  return [...rows].map((r) => ({
    day: r.day,
    tool: r.tool,
    model: r.model,
    token_type: r.token_type,
    query_source: r.query_source,
    tokens: Number(r.tokens),
    cost_usd: Number(r.cost_usd),
  }))
}

export interface VelocityState {
  current_week_usd: string
  trailing_mean_usd: string
  delta_pct: number | null
  is_flagged: boolean
  // why(invariant): present only when those days hold usage with no price, so the amount beside it is a floor and no change is stated.
  current_unpriced?: true
  baseline_unpriced?: true
}

// why(invariant): the trend compares the last seven SETTLED days with the weekly mean of the 28 settled days before them, so a young calendar week never reads as a drop; it needs five full weeks of history or it says nothing.
export const VELOCITY_WINDOW_DAYS = 7
export const VELOCITY_BASELINE_WEEKS = 4

export interface VelocityWindows {
  currentFrom: string
  baselineFrom: string
  through: string
}

export function velocityWindows(settledThrough: string): VelocityWindows {
  return {
    currentFrom: shiftUtcDay(settledThrough, -(VELOCITY_WINDOW_DAYS - 1)),
    baselineFrom: shiftUtcDay(settledThrough, -(VELOCITY_WINDOW_DAYS * (VELOCITY_BASELINE_WEEKS + 1) - 1)),
    through: settledThrough,
  }
}

export async function fetchProjectVelocity(
  tx: Tx,
  projectId: string,
  flagThreshold: number,
  settledThrough: string,
): Promise<VelocityState> {
  const byProject = await fetchProjectVelocities(tx, [projectId], () => flagThreshold, settledThrough)
  return byProject.get(projectId) ?? velocityOf({ current: 0, baseline: 0, hasHistory: false }, flagThreshold)
}

export async function fetchProjectVelocities(
  tx: Tx,
  projectIds: readonly string[],
  thresholdFor: (projectId: string) => number,
  settledThrough: string,
): Promise<Map<string, VelocityState>> {
  if (projectIds.length === 0) return new Map()
  const w = velocityWindows(settledThrough)
  const endIso = `${shiftUtcDay(w.through, 1)}T00:00:00.000Z`
  const currentIso = `${w.currentFrom}T00:00:00.000Z`
  const baselineIso = `${w.baselineFrom}T00:00:00.000Z`
  const historyCutIso = `${shiftUtcDay(w.baselineFrom, 1)}T00:00:00.000Z`
  const rows = await tx.execute<{ project_id: string; current_usd: string; baseline_usd: string; has_history: boolean; current_unpriced: boolean; baseline_unpriced: boolean }>(sql`
    SELECT ids.id::text AS project_id,
           COALESCE(SUM(a.total_cost_usd) FILTER (WHERE a.period_start >= ${currentIso}::timestamptz), 0)::text AS current_usd,
           COALESCE(SUM(a.total_cost_usd) FILTER (WHERE a.period_start < ${currentIso}::timestamptz), 0)::text AS baseline_usd,
           (EXISTS (SELECT 1 FROM project p WHERE p.id = ids.id AND p.created_at < ${historyCutIso}::timestamptz)
            OR EXISTS (
             SELECT 1 FROM attribution_aggregate h
              WHERE h.scope_type = 'project' AND h.scope_id = ids.id
                AND h.period_kind = 'day'
                AND h.period_start < ${historyCutIso}::timestamptz
           )) AS has_history,
           ${projectUnpricedSql(sql`ids.id`, w.currentFrom, w.through)} AS current_unpriced,
           ${projectUnpricedSql(sql`ids.id`, w.baselineFrom, shiftUtcDay(w.currentFrom, -1))} AS baseline_unpriced
      FROM unnest(ARRAY[${sql.join(
        projectIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]) AS ids(id)
      LEFT JOIN attribution_aggregate a
        ON a.scope_type = 'project' AND a.scope_id = ids.id
       AND a.period_kind = 'day'
       AND a.period_start >= ${baselineIso}::timestamptz
       AND a.period_start < ${endIso}::timestamptz
     GROUP BY ids.id
  `)
  const byProject = new Map(
    [...rows].map((r) => [
      r.project_id,
      {
        current: Number(r.current_usd),
        baseline: Number(r.baseline_usd),
        hasHistory: r.has_history === true,
        currentUnpriced: r.current_unpriced === true,
        baselineUnpriced: r.baseline_unpriced === true,
      },
    ]),
  )
  return new Map(
    projectIds.map((id) => [
      id,
      velocityOf(byProject.get(id) ?? { current: 0, baseline: 0, hasHistory: false }, thresholdFor(id)),
    ]),
  )
}

export function velocityOf(
  sums: { current: number; baseline: number; hasHistory: boolean; currentUnpriced?: boolean; baselineUnpriced?: boolean },
  flagThreshold: number,
): VelocityState {
  const mean = sums.baseline / VELOCITY_BASELINE_WEEKS
  const comparable = !sums.currentUnpriced && !sums.baselineUnpriced
  const delta = comparable && sums.hasHistory && mean > 0 ? (sums.current - mean) / mean : null
  return {
    ...(sums.currentUnpriced ? { current_unpriced: true as const } : {}),
    ...(sums.baselineUnpriced ? { baseline_unpriced: true as const } : {}),
    current_week_usd: (sums.currentUnpriced ? codexLowerBoundUsd(sums.current) : sums.current).toFixed(2),
    trailing_mean_usd: (sums.baselineUnpriced ? codexLowerBoundUsd(mean) : mean).toFixed(2),
    delta_pct: delta === null ? null : Number(delta.toFixed(4)),
    is_flagged: delta !== null && delta >= flagThreshold,
  }
}

export interface MemberProject extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  type: string
  wbs_code: string | null
  pursuit_outcome: string | null
  end_date: string | null
  last_day: string | null
  ended: boolean
  region_id: string
  access: 'member' | 'cou-owner' | 'admin'
}

// why(rbac): admits current membership or active ownership of the lead cost-owning unit; a caller with neither is indistinguishable from a missing project
export async function requireProjectMembership(
  tx: Tx,
  teammateId: string,
  code: string,
): Promise<MemberProject | null> {
  const rows = await tx.execute<MemberProject>(sql`
    SELECT p.id::text AS id, p.code, p.display_name, p.type, p.wbs_code, p.pursuit_outcome,
           p.end_date::text AS end_date,
           ${projectLastDaySql(sql`p.end_date`)}::text AS last_day,
           (NOT ${activeProjectPredicate('p')}) AS ended,
           p.region_id::text AS region_id,
           CASE WHEN EXISTS (
             SELECT 1 FROM project_assignment pa
             WHERE pa.project_id = p.id
               AND pa.teammate_id = ${teammateId}::uuid
               AND pa.effective @> now()
           ) THEN 'member' ELSE 'cou-owner' END AS access
    FROM project p
    WHERE p.code = ${code}
      AND (
        EXISTS (
          SELECT 1 FROM project_assignment pa
          WHERE pa.project_id = p.id
            AND pa.teammate_id = ${teammateId}::uuid
            AND pa.effective @> now()
        )
        OR EXISTS (
          SELECT 1 FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id
          WHERE co.org_unit_id = p.cost_owning_unit_id AND bu.is_cost_owning_unit AND bu.retired_at IS NULL
            AND co.teammate_id = ${teammateId}::uuid
            AND co.revoked_at IS NULL
        )
      )
    LIMIT 1
  `)
  return [...rows][0] ?? null
}

// why(rbac): no membership condition; the caller must check the viewer is an admin in scope of region_id
export async function findProjectForAdmin(tx: Tx, code: string): Promise<MemberProject | null> {
  const rows = await tx.execute<MemberProject>(sql`
    SELECT p.id::text AS id, p.code, p.display_name, p.type, p.wbs_code, p.pursuit_outcome,
           p.end_date::text AS end_date,
           ${projectLastDaySql(sql`p.end_date`)}::text AS last_day,
           (NOT ${activeProjectPredicate('p')}) AS ended,
           p.region_id::text AS region_id,
           'admin' AS access
    FROM project p
    WHERE p.code = ${code}
    LIMIT 1
  `)
  return [...rows][0] ?? null
}

export async function fetchProjectAllocation(tx: Tx, projectId: string, window: IsoWindow): Promise<number> {
  const byProject = await fetchProjectAllocations(tx, [projectId], window)
  return byProject.get(projectId) ?? 0
}

// why(invariant): every caller sets the result against the spend of a window, so it is the project's budget for that window: the budgets of the UTC months the window touches added up (poolRowsOfWindow), a one-month window that month's and a two-month one both; a project nothing touches in those months has no entry.
// why(invariant): the window comes from the caller's server clock or chosen period, never SQL now(), so the budget and the spend beside it are read for the same months.
export async function fetchProjectAllocations(
  tx: Tx,
  projectIds: readonly string[],
  window: IsoWindow,
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map()
  const rows = await tx.execute<{ project_id: string; total: string }>(sql`
    SELECT p.id::text AS project_id, COALESCE(SUM(c.budget_usd), 0)::text AS total
    FROM project p
    CROSS JOIN LATERAL (${poolRowsOfWindow(sql`p.id`, window)}) c
    WHERE p.id = ANY(${sql.param([...projectIds])}::uuid[])
    GROUP BY p.id
  `)
  return new Map([...rows].map((r) => [r.project_id, Number(r.total)]))
}
