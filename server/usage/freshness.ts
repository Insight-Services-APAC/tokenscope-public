import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { AggScope } from './consumption'
import { liveOf } from './m365-lane'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export async function aggregateFreshnessMinutes(
  db: AnyDb,
  scope: AggScope,
  scopeId: string,
): Promise<number | null> {
  const rows = await db.execute<{ minutes: string | null }>(sql`
    SELECT FLOOR(EXTRACT(EPOCH FROM (now() - MAX(refresh_at))) / 60)::text AS minutes
    FROM attribution_aggregate
    WHERE scope_type = ${scope} AND scope_id = ${scopeId}::uuid
  `)
  const raw = [...rows][0]?.minutes
  return raw == null ? null : Number(raw)
}

export interface ScopeSetFreshness {
  stalestMinutes: number | null
  neverRefreshed: number
}

export async function aggregateSetFreshness(
  db: AnyDb,
  scope: AggScope,
  scopeIds: readonly string[],
): Promise<ScopeSetFreshness> {
  if (scopeIds.length === 0) return { stalestMinutes: null, neverRefreshed: 0 }
  const rows = await db.execute<{ minutes: string | null; never_refreshed: string }>(sql`
    SELECT FLOOR(EXTRACT(EPOCH FROM (now() - MIN(agg.refresh_at))) / 60)::text AS minutes,
           COUNT(*) FILTER (WHERE agg.refresh_at IS NULL)::text AS never_refreshed
      FROM unnest(ARRAY[${sql.join(
        scopeIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]) AS s(scope_id)
      LEFT JOIN LATERAL (
        SELECT MAX(a.refresh_at) AS refresh_at
          FROM attribution_aggregate a
         WHERE a.scope_type = ${scope} AND a.scope_id = s.scope_id
      ) agg ON TRUE
  `)
  const r = [...rows][0]
  return {
    stalestMinutes: r?.minutes == null ? null : Number(r.minutes),
    neverRefreshed: Number(r?.never_refreshed ?? 0),
  }
}

export async function latestUsageEventMinutes(
  db: AnyDb,
  projectId: string,
): Promise<number | null> {
  const rows = await db.execute<{ minutes: string | null }>(sql`
    SELECT CASE WHEN MAX(u.ts_event) IS NULL THEN NULL
                ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MAX(u.ts_event))) / 60))
           END::text AS minutes
    FROM ${liveOf('v_complete_usage')} u
    WHERE u.project_id = ${projectId}::uuid
  `)
  const raw = [...rows][0]?.minutes
  return raw == null ? null : Number(raw)
}

export function worstFreshness(legs: (number | null)[]): number | null {
  const known = legs.filter((m): m is number => m != null)
  return known.length ? Math.max(...known) : null
}
