import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ServerClock } from '../../shared/reports/clock'
import type { InsightTrial } from '../../shared/usage/insight-trial'
import { fetchInsightCellsFromWindow } from './consumption'
import {
  detectFindings,
  fetchCatalog,
  fetchRateLines,
  fetchSignalCells,
  outputCohortFor,
  type CatalogEntry,
  type Finding,
  type InsightCell,
  type RateLineLite,
  type SignalCell,
} from './insights'
import { buildTrials } from './insight-trials'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const MAX_INSIGHTS = 3
export const INSIGHT_WINDOW_DAYS = 28

export interface AckOrTrialRow extends Record<string, unknown> {
  finding_id: string
  started_on: string | null
}

export function insightWindow(clock: Pick<ServerClock, 'now'>): { startIso: string; endIso: string } {
  const end = Date.parse(clock.now)
  return { startIso: new Date(end - INSIGHT_WINDOW_DAYS * 86_400_000).toISOString(), endIso: new Date(end).toISOString() }
}

// why(rls): teammate_id is filtered explicitly so the read stays scoped on the owner connection, where RLS is bypassed
function ackAndTrialRows(tx: Tx, teammateId: string, clock: Pick<ServerClock, 'today'>) {
  return tx.execute<AckOrTrialRow>(sql`
    SELECT finding_id, NULL::text AS started_on FROM insight_ack
    WHERE teammate_id = ${teammateId}::uuid
      AND month = ${clock.today.slice(0, 7)}
    UNION ALL
    SELECT finding_id, started_on::text AS started_on FROM insight_trial
    WHERE teammate_id = ${teammateId}::uuid
  `)
}

// why(invariant): /me/usage, /me/insights and the assistant's my_usage all read and compose here, so the person reads the same insights and trials in each.
export async function myInsightReads(tx: Tx, teammateId: string, clock: ServerClock) {
  const window = insightWindow(clock)
  const [cells, signals, catalog, lines, rows] = await Promise.all([
    fetchInsightCellsFromWindow(tx, teammateId, window),
    fetchSignalCells(tx, teammateId, window),
    fetchCatalog(tx),
    fetchRateLines(tx, { teammateId }),
    ackAndTrialRows(tx, teammateId, clock),
  ])
  return { cells, signals, catalog, lines, rows, window }
}

export async function composeInsights(
  tx: Tx,
  teammateId: string,
  clock: ServerClock,
  inputs: {
    cells: InsightCell[]
    signals: SignalCell[]
    catalog: CatalogEntry[]
    lines: RateLineLite[]
    rows: Iterable<AckOrTrialRow>
    window: { startIso: string; endIso: string }
  },
): Promise<{ insights: Finding[]; trials: InsightTrial[] }> {
  const rows = [...inputs.rows]
  const hidden = new Set(rows.map((r) => r.finding_id))
  const trialRows = rows.flatMap((r) => (r.started_on != null ? [{ finding_id: r.finding_id, started_on: r.started_on }] : []))
  const trials = await buildTrials(tx, teammateId, trialRows, clock.settledThrough, inputs.catalog, inputs.lines)
  const cohort = await outputCohortFor(tx, inputs.cells, inputs.catalog, inputs.window)
  const insights = detectFindings(inputs.cells, inputs.catalog, inputs.lines, inputs.signals, undefined, cohort)
    .filter((f) => !hidden.has(f.id))
    .slice(0, MAX_INSIGHTS)
  return { insights, trials }
}

export async function loadMyInsights(tx: Tx, teammateId: string, clock: ServerClock) {
  return composeInsights(tx, teammateId, clock, await myInsightReads(tx, teammateId, clock))
}
