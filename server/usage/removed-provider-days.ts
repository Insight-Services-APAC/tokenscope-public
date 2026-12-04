import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { requestRollupRebuild } from './rollup-rebuild'

type Db = PostgresJsDatabase<typeof schema>

export interface RemovedProviderDay {
  teammateId: string | null
  date: string
  tool: string
}

export async function announceRemovedProviderDays(
  db: Pick<Db, 'execute'>,
  removed: readonly RemovedProviderDay[],
): Promise<void> {
  const people = removed.filter((r): r is RemovedProviderDay & { teammateId: string } => r.teammateId !== null)
  if (people.length === 0) return

  const byTool = new Map<string, { people: Set<string>; firstDay: string; lastDay: string }>()
  for (const r of people) {
    const span = byTool.get(r.tool)
    if (!span) {
      byTool.set(r.tool, { people: new Set([r.teammateId]), firstDay: r.date, lastDay: r.date })
      continue
    }
    span.people.add(r.teammateId)
    if (r.date < span.firstDay) span.firstDay = r.date
    if (r.date > span.lastDay) span.lastDay = r.date
  }
  for (const [tool, span] of [...byTool].sort(([a], [b]) => a.localeCompare(b))) {
    await requestRollupRebuild(db, {
      dedupeKey: `provider-days-removed:${tool}`,
      people: [...span.people],
      firstDay: span.firstDay,
      lastDay: span.lastDay,
      tool,
      reason: 'a provider revised usage away',
    })
  }

  const records = JSON.stringify(people.map((r) => ({ teammate_id: r.teammateId, date: r.date })))
  await db.execute(sql`
    WITH removed AS (
      SELECT teammate_id, MIN(date) AS first_day, MAX(date) AS last_day
        FROM jsonb_to_recordset(${records}::jsonb) AS r(teammate_id uuid, date date)
       GROUP BY teammate_id
    )
    INSERT INTO unaccounted_recompute_request (teammate_id, first_day, last_day, requested_at)
    SELECT teammate_id, first_day, last_day, statement_timestamp() FROM removed ORDER BY teammate_id
    ON CONFLICT (teammate_id) DO UPDATE SET
      first_day = LEAST(unaccounted_recompute_request.first_day, EXCLUDED.first_day),
      last_day = GREATEST(unaccounted_recompute_request.last_day, EXCLUDED.last_day),
      requested_at = GREATEST(unaccounted_recompute_request.requested_at + interval '1 microsecond', statement_timestamp())`)
}
