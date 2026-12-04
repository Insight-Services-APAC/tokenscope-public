// why(invariant): call it inside the transaction that made the change so the change and its rebuild request commit together
import { sql, type SQL } from 'drizzle-orm'

export interface RollupRebuildRequest {
  dedupeKey: string
  people: readonly string[] | null
  firstDay: string
  lastDay: string
  tool: string | null
  reason: string
}

export async function requestRollupRebuild(
  tx: { execute: (query: SQL) => PromiseLike<unknown> },
  req: RollupRebuildRequest,
): Promise<void> {
  if (req.people !== null && req.people.length === 0) return
  const people = req.people === null ? sql`NULL::uuid[]` : sql`${sql.param([...new Set(req.people)])}::uuid[]`
  await tx.execute(sql`
    INSERT INTO usage_rollup_rebuild AS r (dedupe_key, people, first_day, last_day, tool, reason)
    VALUES (${req.dedupeKey}, ${people}, ${req.firstDay}::date, ${req.lastDay}::date, ${req.tool}, ${req.reason})
    ON CONFLICT (dedupe_key) DO UPDATE SET
      people = CASE
        WHEN r.people IS NULL OR EXCLUDED.people IS NULL THEN NULL
        ELSE (SELECT array_agg(DISTINCT p) FROM unnest(r.people || EXCLUDED.people) AS p)
      END,
      first_day = LEAST(r.first_day, EXCLUDED.first_day),
      last_day = GREATEST(r.last_day, EXCLUDED.last_day),
      tool = CASE WHEN r.tool IS NOT DISTINCT FROM EXCLUDED.tool THEN r.tool ELSE NULL END,
      reason = EXCLUDED.reason,
      rewind_day = LEAST(COALESCE(r.rewind_day, EXCLUDED.first_day), EXCLUDED.first_day),
      generation = r.generation + 1,
      requested_at = statement_timestamp()
  `)
}

// why(invariant): a transaction that stamps source writes with now() and stays open past the rollup gate's one-minute margin queues this before it commits, so the gate stays closed for those people until the worker rebuilds them from a snapshot that sees the commit.
export async function requestPersonRefresh(
  tx: { execute: (query: SQL) => PromiseLike<unknown> },
  teammateIds: readonly string[],
): Promise<void> {
  if (teammateIds.length === 0) return
  await tx.execute(sql`
    INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
    SELECT p, statement_timestamp() FROM unnest(${sql.param([...new Set(teammateIds)])}::uuid[]) AS p
    ON CONFLICT (teammate_id) DO UPDATE SET requested_at = GREATEST(usage_rollup_refresh.requested_at + interval '1 microsecond', statement_timestamp())`)
}
