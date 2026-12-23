import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ServerClock } from '../../shared/reports/clock'
import { raiseSortMemory } from '../db/sort-memory'
import { chartOf, type MeChart } from './me-usage-spend'
import { resolveClosedWindowGates, resolveRollupCoverage } from './rollup-gate'
import { spendByTool, type SpendWindow } from './spend'

type Tx = PostgresJsDatabase<Record<string, unknown>>

// why(invariant): Home's recent days, the day a person opens and My usage's chart are one read cut the same way, so a day has one amount everywhere, provider-recorded days included.
export async function meRecentSpend(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  clock: ServerClock,
): Promise<MeChart & { totalUsd: number; tokens: number }> {
  // why(perf): the memory setting travels with the coverage read, and today's rows are read once here, so no copy of them is made; nothing shown says how far back the archive reaches, so that isn't read.
  const [coverage] = await Promise.all([resolveRollupCoverage(tx, clock.now, teammateId), raiseSortMemory(tx)])
  const [gate = null] = await resolveClosedWindowGates(tx, coverage, [window], clock.now, teammateId, ['recent'])
  const spend = await spendByTool(tx, { scope: { teammateId, gate }, window, clock, archivedThrough: Promise.resolve(null) })
  return { ...chartOf(spend), totalUsd: spend.totalUsd, tokens: spend.days.reduce((a, d) => a + d.tokens, 0) }
}
