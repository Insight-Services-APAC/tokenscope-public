import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { DayRange, PeopleChanged, RemainingPotential } from '../../shared/finops/campaigns'
import type { DollarLever } from '../../shared/finops/levers'
import type { PersonFinding } from '../../shared/finops/opportunities'
import { shiftUtcDay } from '../../shared/reports/clock'
import { disownedLedgerCellsForPeopleSql } from '../usage/corroborated-otel'
import { fetchRateLinesByScope, type RateLineLite } from '../usage/insights'
import type { ScopedCell, SideUsage } from './campaign-measures'
import { FRONTIER_FINDINGS, frontierNotPriced } from './opportunities'
import { pendingPersonIds } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

export const dayStartIso = (day: string): string => `${day}T00:00:00.000Z`

function isoWindow(range: DayRange): { startIso: string; endIso: string } {
  return { startIso: dayStartIso(range.from), endIso: dayStartIso(shiftUtcDay(range.to, 1)) }
}

export interface GuardrailWindow {
  key: string
  range: DayRange
}

// why(invariant): a person is priced by the cards of their region and of their Business Unit's cost-owning unit, the choice fetchRateLines makes for one person, so people placed alike share one key.
function pricingScope(p: string): SQL {
  return sql`(coalesce(${sql.raw(p)}.region_id::text, '') || '|' || coalesce(${sql.raw(p)}.cou_id::text, ''))`
}

const placedPeople = sql`
  SELECT t.id, t.provisional, t.is_active, t.region_id, c.cost_owning_unit_id AS cou_id
    FROM teammate t
    LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id`

export interface CampaignUsage {
  audience: SideUsage
  rest: SideUsage | null
  activePeopleWeeks: Map<string, number>
  activePeople: Map<string, number>
}

interface UsageRow extends Record<string, unknown> {
  kind: 'cell' | 'day' | 'week' | 'span'
  aud: boolean
  scope: string | null
  day: string | null
  tool: string | null
  model: string | null
  token_type: string | null
  query_source: string | null
  tokens: string | null
  cost_usd: string | null
  window_key: string | null
  people: string | null
}

// why(invariant): one read gives the pooled cells, the active people per day, the distinct active people per week and per window, all from the same per-person cells after each person's disowned sessions are taken out, so the three never disagree.
// why(invariant): a day counts as active when a cell has tokens or cost after that subtraction, the F1 rule, so a zero-rate day is active and an emptied cell is not.
export async function fetchCampaignUsage(
  db: Db,
  members: SQL,
  withRest: boolean,
  range: DayRange,
  weeks: GuardrailWindow[],
): Promise<CampaignUsage> {
  const window = isoWindow(range)
  const restFilter = withRest ? sql`` : sql`AND t.id IN (${members})`
  const activeIn = sql`
    SELECT win.key, ((c.day::date - win.first_day) / 7) AS block, c.teammate_id
      FROM cell c
      JOIN unnest(${sql.param(weeks.map((w) => w.key))}::text[],
                  ${sql.param(weeks.map((w) => w.range.from))}::text[]::date[],
                  ${sql.param(weeks.map((w) => w.range.to))}::text[]::date[]) AS win(key, first_day, last_day)
        ON c.day::date BETWEEN win.first_day AND win.last_day
     WHERE c.aud AND (c.tokens > 0 OR c.cost_usd > 0)`
  const weekArm = weeks.length
    ? sql`
      UNION ALL
      SELECT 'week', TRUE, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, w.key, sum(w.people)::text
        FROM (SELECT a.key, a.block, count(DISTINCT a.teammate_id) AS people FROM (${activeIn}) a GROUP BY a.key, a.block) w
       GROUP BY w.key
      UNION ALL
      SELECT 'span', TRUE, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, a.key, count(DISTINCT a.teammate_id)::text
        FROM (${activeIn}) a
       GROUP BY a.key`
    : sql``
  const rows = await db.execute<UsageRow>(sql`
    WITH people AS MATERIALIZED (
      SELECT p.id, p.aud, CASE WHEN p.aud THEN ${pricingScope('p')} END AS scope
        FROM (SELECT t.id, t.region_id, t.cou_id, (t.id IN (${members})) AS aud
                FROM (${placedPeople}) t
               WHERE NOT t.provisional AND t.is_active ${restFilter}) p
    ), agg AS (
      SELECT a.scope_id AS teammate_id, (a.period_start AT TIME ZONE 'UTC')::date::text AS day,
             COALESCE(a.tool, 'claude-code') AS tool, a.model, a.token_type, a.query_source,
             SUM(a.total_tokens) AS tokens, SUM(a.total_cost_usd) AS cost_usd
        FROM attribution_aggregate a JOIN people p ON p.id = a.scope_id
       WHERE a.scope_type = 'teammate' AND a.period_kind = 'day'
         AND a.period_start >= ${window.startIso}::timestamptz
         AND a.period_start <  ${window.endIso}::timestamptz
       GROUP BY 1, 2, 3, a.model, a.token_type, a.query_source
    ), disowned AS (
      ${disownedLedgerCellsForPeopleSql(sql`SELECT id FROM people`, window)}
    ), cell AS MATERIALIZED (
      SELECT a.teammate_id, p.aud, p.scope, a.day, a.tool, a.model, a.token_type, a.query_source,
             GREATEST(a.tokens - COALESCE(d.tokens, 0), 0) AS tokens,
             GREATEST(a.cost_usd - COALESCE(d.cost_usd, 0), 0) AS cost_usd
        FROM agg a
        JOIN people p ON p.id = a.teammate_id
        LEFT JOIN disowned d
          ON d.teammate_id = a.teammate_id AND d.tool = a.tool
         AND d.day = a.day AND d.model = a.model AND d.token_type = a.token_type
         AND d.query_source IS NOT DISTINCT FROM a.query_source
    )
    SELECT 'cell' AS kind, aud, scope, day, tool, model, token_type, query_source,
           SUM(tokens)::text AS tokens, SUM(cost_usd)::text AS cost_usd, NULL::text AS window_key, NULL::text AS people
      FROM cell
     GROUP BY aud, scope, day, tool, model, token_type, query_source
    UNION ALL
    SELECT 'day', aud, NULL, day, NULL, NULL, NULL, NULL, NULL, NULL, NULL, count(DISTINCT teammate_id)::text
      FROM cell
     WHERE tokens > 0 OR cost_usd > 0
     GROUP BY aud, day
    ${weekArm}
  `)
  const audience: { cells: ScopedCell[]; activePeopleByDay: Map<string, number> } = { cells: [], activePeopleByDay: new Map() }
  const rest: typeof audience = { cells: [], activePeopleByDay: new Map() }
  const activePeopleWeeks = new Map<string, number>(weeks.map((w) => [w.key, 0]))
  const activePeople = new Map<string, number>(weeks.map((w) => [w.key, 0]))
  for (const r of rows) {
    const side = r.aud ? audience : rest
    if (r.kind === 'week' && r.window_key !== null) activePeopleWeeks.set(r.window_key, Number(r.people))
    else if (r.kind === 'span' && r.window_key !== null) activePeople.set(r.window_key, Number(r.people))
    else if (r.kind === 'day' && r.day !== null) side.activePeopleByDay.set(r.day, Number(r.people))
    else if (r.kind === 'cell' && r.day !== null && r.tool !== null && r.model !== null && r.token_type !== null)
      side.cells.push({
        scope: r.scope,
        day: r.day,
        tool: r.tool,
        model: r.model,
        token_type: r.token_type,
        query_source: r.query_source,
        tokens: Number(r.tokens),
        cost_usd: Number(r.cost_usd),
      })
  }
  return { audience, rest: withRest ? rest : null, activePeopleWeeks, activePeople }
}

const LEVER_LOW: Record<DollarLever, SQL> = {
  R1: sql.raw('f.r1_low_usd'),
  R2: sql.raw('f.r2_low_usd'),
  R3: sql.raw('f.r3_low_usd'),
  R4: sql.raw('f.r4_low_usd'),
  R5: sql.raw('f.r5_low_usd'),
  R9: sql.raw('f.r9_low_usd'),
}

const LEVER_HIGH: Record<DollarLever, SQL> = {
  R1: sql.raw('f.r1_high_usd'),
  R2: sql.raw('f.r2_high_usd'),
  R3: sql.raw('f.r3_high_usd'),
  R4: sql.raw('f.r4_high_usd'),
  R5: sql.raw('f.r5_high_usd'),
  R9: sql.raw('f.r9_high_usd'),
}

export interface RemainingRow extends Record<string, unknown> {
  pending: number
  low: string | null
  high: string | null
  frontier_findings: PersonFinding[] | null
}

// why(invariant): the remaining potential is unknown (null), never a measured zero, while the audience has no person row on the lever day or anyone in it is still due one, as when their snapshot failed and the day was completed without them.
// why(invariant): a frontier lever whose findings in the audience are all unpriced stored zeros in its lever columns, so it reads as not priced, the reading Opportunities gives the same rows; where some are priced the sum is of those.
export function remainingPotentialOf(row: RemainingRow | undefined, lever: DollarLever, leverDay: string): RemainingPotential | null {
  if (!row || row.pending > 0 || row.low === null || row.high === null) return null
  const notPriced = lever === 'R1' || lever === 'R9' ? frontierNotPriced([row], lever) : null
  if (notPriced) return { notPriced, leverDay }
  return { range: { low: Number(row.low), high: Number(row.high) }, leverDay }
}

export async function fetchRemainingPotential(
  db: Db,
  members: SQL,
  lever: DollarLever,
  leverDay: string,
): Promise<RemainingPotential | null> {
  const frontier = lever === 'R1' || lever === 'R9'
  const [row] = [
    ...(await db.execute<RemainingRow>(sql`
      WITH m AS MATERIALIZED (${members}),
      lever AS MATERIALIZED (
        SELECT ${LEVER_LOW[lever]} AS low, ${LEVER_HIGH[lever]} AS high, ${frontier ? FRONTIER_FINDINGS : sql`NULL::jsonb`} AS frontier
          FROM finops_lever_day f
         WHERE f.day = ${leverDay}::date AND f.project_id IS NULL AND f.teammate_id IN (SELECT id FROM m))
      SELECT (SELECT count(*)::int FROM (${pendingPersonIds(sql`${leverDay}::date`)}) p WHERE p.id IN (SELECT id FROM m)) AS pending,
             (SELECT sum(low)::text FROM lever) AS low,
             (SELECT sum(high)::text FROM lever) AS high,
             (SELECT jsonb_agg(e) FROM lever l CROSS JOIN LATERAL jsonb_array_elements(l.frontier) e) AS frontier_findings`)),
  ]
  return remainingPotentialOf(row, lever, leverDay)
}

export async function fetchPendingAudience(
  db: Db,
  members: SQL,
  day: string,
  limit: number,
  skip: ReadonlySet<string>,
): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    SELECT p.id::text AS id FROM (${pendingPersonIds(sql`${day}::date`)}) p
     WHERE p.id IN (${members})
     ORDER BY 1
     LIMIT ${limit + skip.size}`)
  return [...rows].map((r) => r.id).filter((id) => !skip.has(id)).slice(0, limit)
}

// why(invariant): had counts the audience whose F1 row on the day before the start holds the lever's finding, changed counts those whose row on the checkpoint day exists without it, so a person who stopped using AI is not counted as changed; until every person due a row on either day has one, the count is pending.
export async function fetchPeopleChanged(
  db: Db,
  members: SQL,
  finding: string,
  beforeDay: string,
  checkpointDay: string,
): Promise<PeopleChanged> {
  const has = (alias: string) => sql`${sql.raw(alias)}.findings @> jsonb_build_array(jsonb_build_object('id', ${finding}::text))`
  const [row] = [
    ...(await db.execute<{ pending: number; had: number; changed: number; audience: number }>(sql`
      WITH m AS MATERIALIZED (${members}),
      pending AS (
        SELECT p.id FROM (${pendingPersonIds(sql`${beforeDay}::date`)}) p WHERE p.id IN (SELECT id FROM m)
        UNION
        SELECT p.id FROM (${pendingPersonIds(sql`${checkpointDay}::date`)}) p WHERE p.id IN (SELECT id FROM m)
      ), had AS (
        SELECT f.teammate_id FROM finops_lever_day f
         WHERE f.day = ${beforeDay}::date AND f.project_id IS NULL
           AND f.teammate_id IN (SELECT id FROM m) AND ${has('f')}
      )
      SELECT (SELECT count(*)::int FROM pending) AS pending,
             (SELECT count(*)::int FROM had) AS had,
             (SELECT count(*)::int FROM had h
               WHERE EXISTS (SELECT 1 FROM finops_lever_day g
                              WHERE g.day = ${checkpointDay}::date AND g.project_id IS NULL
                                AND g.teammate_id = h.teammate_id AND NOT ${has('g')})) AS changed,
             (SELECT count(*)::int FROM m) AS audience`)),
  ]
  if (!row) return { available: false, pending: 0 }
  if (row.pending > 0) return { available: false, pending: row.pending }
  return { available: true, changed: row.changed, had: row.had, audience: row.audience }
}

export async function fetchAudienceRateLines(db: Db, members: SQL, day: string): Promise<Map<string, RateLineLite[]>> {
  const who = sql`
    SELECT DISTINCT ${pricingScope('p')} AS who_key, p.region_id, p.cou_id
      FROM (${placedPeople}) p
     WHERE p.id IN (${members})`
  return fetchRateLinesByScope(db, who, dayStartIso(day))
}
