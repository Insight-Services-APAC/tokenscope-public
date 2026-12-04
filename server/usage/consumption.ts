import { sql } from 'drizzle-orm'
import { disownedLedgerCellsSql } from './corroborated-otel'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { activeProjectPredicate } from '../db/project-predicates'
import { cacheStats, pivotByModel, pivotByTokenType, type BreakdownCell } from './breakdowns'
import type { CacheStats, ModelSpend, TokenTypeSpend } from '../../shared/schemas/usage'
import { classifyQuerySource } from '../../shared/usage/query-source'
import type { InsightCell } from './insights'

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

interface SeriesRow extends Record<string, unknown> {
  day: string
  cost_usd: string
  tokens: string
}

export async function fetchDailySeries(
  tx: Tx,
  scope: AggScope,
  scopeId: string,
  windowDays: number,
): Promise<DaySpend[]> {
  const rows = await tx.execute<SeriesRow>(sql`
    SELECT (period_start AT TIME ZONE 'UTC')::date::text AS day,
           SUM(total_cost_usd)::text AS cost_usd,
           SUM(total_tokens)::text AS tokens
    FROM attribution_aggregate
    WHERE scope_type = ${scope} AND scope_id = ${scopeId}::uuid
      AND period_kind = 'day'
      AND period_start >= (now() - make_interval(days => ${windowDays}))
    GROUP BY 1 ORDER BY 1
  `)
  return [...rows].map((r) => ({
    day: r.day,
    cost_usd: Number(r.cost_usd).toFixed(2),
    tokens: Number(r.tokens),
  }))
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
): Promise<WindowTotals> {
  const rows = await tx.execute<WindowRow>(sql`
    SELECT model, token_type, query_source,
           SUM(total_tokens)::text AS tokens,
           SUM(total_cost_usd)::text AS cost_usd,
           SUM(advisory_cost_usd)::text AS advisory_cost_usd
    FROM attribution_aggregate
    WHERE scope_type = ${scope} AND scope_id = ${scopeId}::uuid
      AND period_kind = 'day'
      AND period_start >= (now() - make_interval(days => ${windowDays}))
    GROUP BY model, token_type, query_source
  `)
  const cells: BreakdownCell[] = []
  let cost = 0
  let tokens = 0
  let advisory = 0
  let mainTokens = 0
  let auxTokens = 0
  let unknownTokens = 0
  let auxCost = 0
  for (const r of [...rows]) {
    const c = Number(r.cost_usd)
    const t = Number(r.tokens)
    cost += c
    tokens += t
    advisory += Number(r.advisory_cost_usd)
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
    advisory_cost_usd: advisory,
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
  const rows = await tx.execute<WindowRow & { day: string }>(sql`
    WITH agg AS (
      SELECT (period_start AT TIME ZONE 'UTC')::date::text AS day,
             model, token_type, query_source,
             SUM(total_tokens) AS tokens,
             SUM(total_cost_usd) AS cost_usd
      FROM attribution_aggregate
      WHERE scope_type = 'teammate' AND scope_id = ${teammateId}::uuid
        AND period_kind = 'day'
        AND period_start >= ${window.startIso}::timestamptz
        AND period_start <  ${window.endIso}::timestamptz
      GROUP BY 1, model, token_type, query_source
    ), disowned AS (
      ${disownedLedgerCellsSql(teammateId, window)}
    )
    SELECT a.day, a.model, a.token_type, a.query_source,
           GREATEST(a.tokens - COALESCE(d.tokens, 0), 0)::text AS tokens,
           GREATEST(a.cost_usd - COALESCE(d.cost_usd, 0), 0)::text AS cost_usd
    FROM agg a
    LEFT JOIN disowned d
      ON d.day = a.day AND d.model = a.model AND d.token_type = a.token_type
     AND d.query_source IS NOT DISTINCT FROM a.query_source
  `)
  return [...rows].map((r) => ({
    day: r.day,
    tool: 'claude-code',
    model: r.model,
    token_type: r.token_type,
    query_source: r.query_source,
    tokens: Number(r.tokens),
    cost_usd: Number(r.cost_usd),
  }))
}

export interface AdvisorySpend {
  usd: number
  materialisedDays: Set<string>
}

export async function fetchAdvisorySpend(
  tx: Tx,
  scope: AggScope,
  scopeId: string,
  window: { startIso: string; endIso: string },
): Promise<AdvisorySpend | null> {
  const rows = await tx.execute<{ advisory_cost_usd: string | null; days: string[] | null }>(sql`
    SELECT SUM(advisory_cost_usd)::text AS advisory_cost_usd,
           ARRAY_AGG(DISTINCT (period_start AT TIME ZONE 'UTC')::date::text) AS days
    FROM attribution_aggregate
    WHERE scope_type = ${scope} AND scope_id = ${scopeId}::uuid
      AND period_kind = 'day'
      AND period_start >= ${window.startIso}::timestamptz
      AND period_start <  ${window.endIso}::timestamptz
  `)
  const row = [...rows][0]
  if (row?.advisory_cost_usd == null) return null
  return { usd: Number(row.advisory_cost_usd), materialisedDays: new Set(row.days ?? []) }
}

export interface VelocityState {
  current_week_usd: string
  trailing_mean_usd: string
  delta_pct: number | null
  is_flagged: boolean
}

function isoWeekStartUtc(d: Date): string {
  const day = d.getUTCDay()
  const offset = (day + 6) % 7
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset)
  return new Date(monday).toISOString().slice(0, 10)
}

export async function fetchProjectVelocity(
  tx: Tx,
  projectId: string,
  flagThreshold: number,
): Promise<VelocityState> {
  const byProject = await fetchProjectVelocities(tx, [projectId], () => flagThreshold)
  return byProject.get(projectId) ?? velocityFromWeeks(new Map(), flagThreshold)
}

export async function fetchProjectVelocities(
  tx: Tx,
  projectIds: readonly string[],
  thresholdFor: (projectId: string) => number,
): Promise<Map<string, VelocityState>> {
  if (projectIds.length === 0) return new Map()
  const rows = await tx.execute<{ project_id: string; week: string; cost_usd: string }>(sql`
    SELECT scope_id::text AS project_id,
           date_trunc('week', period_start AT TIME ZONE 'UTC')::date::text AS week,
           SUM(total_cost_usd)::text AS cost_usd
    FROM attribution_aggregate
    WHERE scope_type = 'project'
      AND scope_id = ANY(ARRAY[${sql.join(
        projectIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])
      AND period_kind = 'day'
      AND period_start >= date_trunc('week', now() AT TIME ZONE 'UTC') - interval '28 days'
    GROUP BY 1, 2 ORDER BY 1, 2
  `)
  const byProject = new Map<string, Map<string, number>>()
  for (const r of [...rows]) {
    let weeks = byProject.get(r.project_id)
    if (!weeks) byProject.set(r.project_id, (weeks = new Map()))
    weeks.set(r.week, Number(r.cost_usd))
  }
  return new Map(
    projectIds.map((id) => [
      id,
      velocityFromWeeks(byProject.get(id) ?? new Map(), thresholdFor(id)),
    ]),
  )
}

function velocityFromWeeks(byWeek: Map<string, number>, flagThreshold: number): VelocityState {
  const now = new Date()
  const current = byWeek.get(isoWeekStartUtc(now)) ?? 0
  const priorKeys = [1, 2, 3, 4].map((w) =>
    isoWeekStartUtc(new Date(now.getTime() - w * 7 * 86_400_000)),
  )
  const hasHistory = priorKeys.some((k) => byWeek.has(k))
  const mean = priorKeys.reduce((a, k) => a + (byWeek.get(k) ?? 0), 0) / priorKeys.length
  const delta = hasHistory && mean > 0 ? (current - mean) / mean : null
  return {
    current_week_usd: current.toFixed(2),
    trailing_mean_usd: mean.toFixed(2),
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
  end_date: string | null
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
    SELECT p.id::text AS id, p.code, p.display_name, p.type, p.wbs_code,
           p.end_date::text AS end_date,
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
          SELECT 1 FROM cou_owner co
          WHERE co.org_unit_id = p.cost_owning_unit_id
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
    SELECT p.id::text AS id, p.code, p.display_name, p.type, p.wbs_code,
           p.end_date::text AS end_date,
           (NOT ${activeProjectPredicate('p')}) AS ended,
           p.region_id::text AS region_id,
           'admin' AS access
    FROM project p
    WHERE p.code = ${code}
    LIMIT 1
  `)
  return [...rows][0] ?? null
}

export async function fetchProjectAllocation(tx: Tx, projectId: string): Promise<number> {
  const byProject = await fetchProjectAllocations(tx, [projectId])
  return byProject.get(projectId) ?? 0
}

export async function fetchProjectAllocations(
  tx: Tx,
  projectIds: readonly string[],
  at?: string,
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map()
  const rows = await tx.execute<{ project_id: string; total: string }>(sql`
    SELECT scope_id::text AS project_id, COALESCE(SUM(budget_usd), 0)::text AS total
    FROM allocation
    WHERE scope_type = 'project'
      AND scope_id = ANY(ARRAY[${sql.join(
        projectIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])
      AND allocation_kind IN ('baseline', 'top-up')
      AND teammate_id IS NULL
      AND effective @> ${at === undefined ? sql`now()` : sql`${at}::timestamptz`}
    GROUP BY scope_id
  `)
  return new Map([...rows].map((r) => [r.project_id, Number(r.total)]))
}
