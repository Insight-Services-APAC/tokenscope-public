import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { toolToVendor, vendorProvider } from '../../shared/usage/vendor'
import { microsoftSurfaceAdapter } from '../../shared/usage/microsoft-surface'
import type { UsageScope } from './engine/scope'
import { subjectLane } from './teammate'
import type { RollupGate } from '../usage/rollup-gate'
import type { UsageWindow } from './params'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const MICROSOFT_PROVIDER = microsoftSurfaceAdapter.provider
const M365_PEOPLE_WORKER = 'm365-people-pull'

export const TEAMMATE_FRESHNESS_THRESHOLD_HOURS = 12

export interface ProviderFreshness {
  provider: string
  source: string | null
  observedAt: string | null
  ageHours: number | null
}

export interface SubjectFreshness {
  providers: ProviderFreshness[]
  thresholdHours: number
  stale: ProviderFreshness | null
}

export async function subjectFreshness(
  tx: Tx,
  scope: UsageScope,
  subjectId: string,
  win: UsageWindow,
  now: Date,
  gate: RollupGate | null = null,
): Promise<SubjectFreshness> {
  const toolRows = await tx.execute<{ tool: string | null; provenance: string | null }>(sql`
    SELECT DISTINCT u.tool AS tool, u.usage_provenance AS provenance
      FROM (${subjectLane(scope, subjectId, win, gate)}) u`)
  const relevant = new Set<string>()
  for (const r of [...toolRows]) {
    if (r.provenance === 'otel-emitted') continue
    const provider = vendorProvider(toolToVendor(r.tool))
    if (provider) relevant.add(provider)
  }

  if (relevant.size === 0) {
    return { providers: [], thresholdHours: TEAMMATE_FRESHNESS_THRESHOLD_HOURS, stale: null }
  }

  // why(provider): freshness is per source, not per provider; sources are pulled independently per org or connector.
  const clockRows = await tx.execute<{
    provider: string
    source: string
    observed_at: string | null
  }>(sql`
    WITH relevant_source AS (
      SELECT DISTINCT f.provider, f.source
        FROM provider_usage_fact f
       WHERE f.teammate_id = ${subjectId}::uuid
         AND f.date >= ${win.startIso}::date
         AND f.date <  ${win.endIso}::date
    )
    SELECT rs.provider AS provider,
           rs.source   AS source,
           -- why(perf): the newest write is one index lookup on provider_usage_fact_source_pulled_at_idx, not a join over the source.
           GREATEST(
             (SELECT MAX(f.pulled_at) FROM provider_usage_fact f
               WHERE f.source = rs.source AND f.provider = rs.provider),
             (SELECT o.observed_at FROM provider_source_observation o
               WHERE o.kind = 'transform' AND o.source = rs.source)
           )::text AS observed_at
      FROM relevant_source rs`)

  const stalestSource = new Map<string, { source: string; observedMs: number }>()
  for (const r of [...clockRows]) {
    const ms = r.observed_at ? Date.parse(r.observed_at) : NaN
    if (!Number.isFinite(ms)) continue
    const cur = stalestSource.get(r.provider)
    if (!cur || ms < cur.observedMs) stalestSource.set(r.provider, { source: r.source, observedMs: ms })
  }

  if (relevant.has(MICROSOFT_PROVIDER)) {
    const [run] = [
      ...(await tx.execute<{ observed_at: string | null }>(sql`
        SELECT r.finished_at::text AS observed_at
          FROM worker_run r
         WHERE r.worker_name = ${M365_PEOPLE_WORKER} AND r.status = 'success'
         ORDER BY r.started_at DESC
         LIMIT 1`)),
    ]
    const ms = run?.observed_at ? Date.parse(run.observed_at) : NaN
    if (Number.isFinite(ms)) stalestSource.set(MICROSOFT_PROVIDER, { source: M365_PEOPLE_WORKER, observedMs: ms })
  }

  const providers: ProviderFreshness[] = [...relevant]
    .sort()
    .map((provider) => {
      const hit = stalestSource.get(provider)
      if (!hit) return { provider, source: null, observedAt: null, ageHours: null }
      return {
        provider,
        source: hit.source,
        observedAt: new Date(hit.observedMs).toISOString(),
        ageHours: Number(((now.getTime() - hit.observedMs) / 3_600_000).toFixed(2)),
      }
    })

  const staleRank = (p: ProviderFreshness): number =>
    p.ageHours == null ? Number.MAX_SAFE_INTEGER : p.ageHours
  const past = providers
    .filter((p) => p.ageHours == null || p.ageHours > TEAMMATE_FRESHNESS_THRESHOLD_HOURS)
    .sort((a, b) => staleRank(b) - staleRank(a))
  const stale = past[0] ?? null

  return { providers, thresholdHours: TEAMMATE_FRESHNESS_THRESHOLD_HOURS, stale }
}
