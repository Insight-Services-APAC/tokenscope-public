import { sql } from 'drizzle-orm'
import { disownedLedgerCellsForPeopleSql } from '../corroborated-otel'
import type { InsightCell, SignalCell } from '../insights'
import type { SpendTx } from './core'
import { UNNAMED_TOOL } from '../../../shared/usage/provider-capabilities'
import { rollupUnpriced } from './unpriced'

export interface HabitWindow {
  startIso: string
  endIso: string
}

// why(invariant): unpricedTools are the tools where some of the person's usage has no price, so their dollars there are a floor. A Codex request that raised credits only has no tokens and no dollars, so no cell holds it: the person and the day still count.
export interface PersonHabitUse {
  cells: (InsightCell & { firstDay: string })[]
  signals: (SignalCell & { firstDay: string })[]
  activeDays: number
  unpricedTools: string[]
}

interface CellRow extends Record<string, unknown> {
  teammate_id: string
  tool: string | null
  model: string | null
  token_type: string | null
  query_source: string | null
  tokens: string | null
  cost_usd: string | null
  first_day: string | null
  days: string[] | null
}

interface SignalRow extends Record<string, unknown> {
  teammate_id: string
  tool: string
  signal_name: string
  sample_count: string
  sum_value: number
  min_value: number
  max_value: number
  first_day: string
}

// why(invariant): the window's habit cells for many people at once, by the rule fetchInsightCellsFromWindow applies to one: each person's disowned sessions come out of their own cells, and a cell left with neither tokens nor cost is no use, so an active day here is an active day there.
// why(perf): the caller hands over a bounded batch of people, so both reads go through the (scope, person, period) and (person, time) indexes and never scan the window whole.
export async function habitUseOfPeople(
  tx: SpendTx,
  teammateIds: readonly string[],
  window: HabitWindow,
): Promise<Map<string, PersonHabitUse>> {
  const out = new Map<string, PersonHabitUse>()
  if (!teammateIds.length) return out
  const ids = sql`${sql.param([...teammateIds])}::text[]::uuid[]`
  const rows = await tx.execute<CellRow>(sql`
    WITH agg AS (
      SELECT a.scope_id AS teammate_id, (a.period_start AT TIME ZONE 'UTC')::date::text AS day,
             COALESCE(a.tool, ${UNNAMED_TOOL}) AS tool, a.model, a.token_type, a.query_source,
             SUM(a.total_tokens) AS tokens, SUM(a.total_cost_usd) AS cost_usd
        FROM attribution_aggregate a
       WHERE a.scope_type = 'teammate' AND a.scope_id = ANY (${ids}) AND a.period_kind = 'day'
         AND a.period_start >= ${window.startIso}::timestamptz
         AND a.period_start <  ${window.endIso}::timestamptz
       GROUP BY 1, 2, 3, a.model, a.token_type, a.query_source
    ), disowned AS (
      ${disownedLedgerCellsForPeopleSql(sql`SELECT unnest(${ids})`, window)}
    ), cell AS MATERIALIZED (
      SELECT a.teammate_id, a.day, a.tool, a.model, a.token_type, a.query_source,
             GREATEST(a.tokens - COALESCE(d.tokens, 0), 0) AS tokens,
             GREATEST(a.cost_usd - COALESCE(d.cost_usd, 0), 0) AS cost_usd
        FROM agg a
        LEFT JOIN disowned d
          ON d.teammate_id = a.teammate_id AND d.tool = a.tool
         AND d.day = a.day AND d.model = a.model AND d.token_type = a.token_type
         AND d.query_source IS NOT DISTINCT FROM a.query_source
    )
    SELECT teammate_id::text AS teammate_id, tool, model, token_type, query_source,
           SUM(tokens)::text AS tokens, SUM(cost_usd)::text AS cost_usd, MIN(day) AS first_day, NULL::text[] AS days
      FROM cell WHERE tokens > 0 OR cost_usd > 0
     GROUP BY teammate_id, tool, model, token_type, query_source
    UNION ALL
    SELECT teammate_id::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ARRAY_AGG(DISTINCT day)
      FROM cell WHERE tokens > 0 OR cost_usd > 0
     GROUP BY teammate_id
  `)
  const activeDays = new Map<string, Set<string>>()
  const addDays = (id: string, days: readonly string[]) => {
    const all = activeDays.get(id) ?? new Set<string>()
    for (const d of days) all.add(d)
    activeDays.set(id, all)
    of(id).activeDays = all.size
  }
  const of = (id: string) => {
    const use = out.get(id) ?? { cells: [], signals: [], activeDays: 0, unpricedTools: [] }
    out.set(id, use)
    return use
  }
  for (const r of rows) {
    if (r.days !== null) addDays(r.teammate_id, r.days)
    else if (r.tool !== null && r.model !== null && r.token_type !== null && r.first_day !== null)
      of(r.teammate_id).cells.push({
        day: r.first_day,
        firstDay: r.first_day,
        tool: r.tool,
        model: r.model,
        token_type: r.token_type,
        query_source: r.query_source,
        tokens: Number(r.tokens),
        cost_usd: Number(r.cost_usd),
      })
  }
  const gaps = await tx.execute<{ teammate_id: string; tool: string; days: string[] }>(sql`
    SELECT u.teammate_id::text AS teammate_id, u.tool, ARRAY_AGG(DISTINCT u.day::text) AS days
      FROM usage_rollup_daily u
     WHERE u.teammate_id = ANY (${ids}) AND u.usage_provenance = 'otel-emitted'
       AND u.day >= (${window.startIso}::timestamptz AT TIME ZONE 'UTC')::date
       AND u.day <  (${window.endIso}::timestamptz AT TIME ZONE 'UTC')::date
       AND ${rollupUnpriced('u')} > 0
     GROUP BY u.teammate_id, u.tool
  `)
  for (const g of gaps) {
    addDays(g.teammate_id, g.days)
    of(g.teammate_id).unpricedTools.push(g.tool)
  }
  const signals = await tx.execute<SignalRow>(sql`
    SELECT teammate_id::text AS teammate_id, tool, signal_name, COUNT(*)::text AS sample_count,
           SUM(value)::float8 AS sum_value, MIN(value)::float8 AS min_value, MAX(value)::float8 AS max_value,
           MIN((ts_event AT TIME ZONE 'UTC')::date)::text AS first_day
      FROM usage_signal_record
     WHERE teammate_id = ANY (${ids})
       AND ts_event >= ${window.startIso}::timestamptz
       AND ts_event <  ${window.endIso}::timestamptz
     GROUP BY teammate_id, tool, signal_name
  `)
  for (const r of signals)
    out.get(r.teammate_id)?.signals.push({
      tool: r.tool,
      signal_name: r.signal_name,
      sample_count: Number(r.sample_count),
      sum_value: r.sum_value,
      min_value: r.min_value,
      max_value: r.max_value,
      firstDay: r.first_day,
    })
  return out
}

// why(invariant): everyone the usage totals show using a tool, provider-reported use included, so a page built from request detail can say how many people that detail leaves out. A person counts once a tool, in the region they are in now.
export async function peopleUsingTools(
  tx: SpendTx,
  tools: ReadonlyMap<string, readonly string[]>,
  days: { from: string; to: string },
): Promise<{ key: string; regionId: string | null; people: number }[]> {
  const pairs = [...tools].flatMap(([key, names]) => names.map((name) => ({ key, name })))
  const rows = await tx.execute<{ key: string; region_id: string | null; people: number }>(sql`
    SELECT k.key, t.region_id::text AS region_id, COUNT(DISTINCT u.teammate_id)::int AS people
      FROM unnest(${sql.param(pairs.map((p) => p.key))}::text[], ${sql.param(pairs.map((p) => p.name))}::text[]) AS k(key, tool)
      JOIN usage_rollup_daily u ON u.tool = k.tool
      JOIN teammate t ON t.id = u.teammate_id AND NOT t.provisional
     WHERE u.day BETWEEN ${days.from}::date AND ${days.to}::date
       AND (u.tokens > 0 OR u.cost_usd > 0)
     GROUP BY k.key, t.region_id
  `)
  return [...rows].map((r) => ({ key: r.key, regionId: r.region_id, people: r.people }))
}
