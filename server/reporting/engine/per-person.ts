import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { concentrationBandsJson, concentrationFromBands, type ConcentrationBand } from './concentration-sql'
import { momPaceWindow, type UsageWindow } from '../params'
import type { MonthRangeUtc } from '../../utils/period'
import { scopeSql, type UsageScope, rollupFrom } from './scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface PerPersonKpi {
  medianUsd: number
  top1: number
  top5: number
  top10: number
  emittingPeople: number
  peopleMomDelta: number | null
  medianMomDeltaPct: number | null
}

interface CohortRow extends Record<string, unknown> {
  bands: ConcentrationBand[] | string
  emitting: string
}

// why(rbac): the lane is unaliased, so a scope clamp must address bare columns (teammate_id, cost_owning_unit_id).
async function fetchCohort(tx: Tx, scope: UsageScope, window: UsageWindow) {
  const [row] = await tx.execute<CohortRow>(sql`
    WITH per_person AS MATERIALIZED (
      SELECT COALESCE(SUM(cost_usd), 0) AS cost,
             bool_or(usage_provenance = 'otel-emitted') AS emitting
      FROM ${rollupFrom(scope, null)}
      WHERE ${scopeSql(scope)}
        AND day >= ${window.startIso.slice(0, 10)}::date
        AND day <  ${window.endIso.slice(0, 10)}::date
      GROUP BY teammate_id
      HAVING COALESCE(SUM(cost_usd), 0) > 0
    )
    SELECT ${concentrationBandsJson(sql`per_person`)} AS bands,
           (SELECT COUNT(*) FROM per_person WHERE emitting)::text AS emitting`)
  return {
    stats: concentrationFromBands(row?.bands ?? []),
    emittingPeople: Number(row?.emitting ?? 0),
  }
}

export async function fetchPerPerson(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
  opts: { momMonthRange?: MonthRangeUtc | null; asOfDate?: string | null } = {},
): Promise<PerPersonKpi> {
  const { stats, emittingPeople } = await fetchCohort(tx, scope, window)

  let peopleMomDelta: number | null = null
  let medianMomDeltaPct: number | null = null
  if (opts.momMonthRange && opts.asOfDate) {
    const prevWindow = momPaceWindow(opts.momMonthRange, new Date(`${opts.asOfDate}T00:00:00.000Z`))
    const prev = await fetchCohort(tx, scope, prevWindow)
    peopleMomDelta = stats.activeUsers - prev.stats.activeUsers
    medianMomDeltaPct =
      prev.stats.medianUsd > 0
        ? (stats.medianUsd - prev.stats.medianUsd) / prev.stats.medianUsd
        : null
  }

  return {
    medianUsd: stats.medianUsd,
    top1: stats.top1,
    top5: stats.top5,
    top10: stats.top10,
    emittingPeople,
    peopleMomDelta,
    medianMomDeltaPct,
  }
}
