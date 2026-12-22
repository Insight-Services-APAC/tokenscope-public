import { createError } from 'h3'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Tx = PostgresJsDatabase<typeof schema>

// why(perf): a budget is carried on at most once a month, so this many steps is ten years of monthly changes; past it the walk stops at the row it reached.
export const MAX_CARRY_STEPS = 120

type Alias = 'prev' | 'next' | 'e' | 'c' | 'a'

// why(invariant): a new amount on a running budget cuts its row at the month start and a new row carries it on: the new row's creating event is the update of the row it came from. The two are one budget only while they are the same project, kind and pool and still meet; a budget created on its own names another event, and rows whose dates were since pulled apart are two budgets.
export function carriedOnBy(prev: Alias, next: Alias, event: Alias): SQL {
  return sql.raw(`${event}.id = ${next}.created_event_id
    AND ${event}.event_type = 'allocation-updated' AND ${event}.subject_kind = 'allocation' AND ${event}.subject_id = ${prev}.id
    AND ${prev}.scope_type = 'project' AND ${next}.scope_type = 'project' AND ${prev}.scope_id = ${next}.scope_id
    AND ${prev}.allocation_kind = ${next}.allocation_kind
    AND ${prev}.teammate_id IS NULL AND ${next}.teammate_id IS NULL
    AND upper(${prev}.effective) = lower(${next}.effective)`)
}

export interface CarriedTo {
  id: string
  from_day: string | null
}

// why(invariant): the row that carries this budget on now, after however many changes of amount; null when the row was never cut, so an ordinary earlier budget points nowhere.
export async function carriedTo(tx: Tx, args: { id: string; projectId: string }): Promise<CarriedTo | null> {
  const [row] = await tx.execute<{ id: string; from_day: string | null }>(sql`
    WITH RECURSIVE walk AS (
      SELECT a.id, 0 AS step FROM allocation a
       WHERE a.id = ${args.id}::uuid AND a.scope_type = 'project' AND a.scope_id = ${args.projectId}::uuid
      UNION ALL
      SELECT next.id, w.step + 1
        FROM walk w
        JOIN allocation prev ON prev.id = w.id
        JOIN allocation next ON next.scope_type = 'project' AND next.scope_id = ${args.projectId}::uuid
        JOIN audit_event e ON ${carriedOnBy('prev', 'next', 'e')}
       WHERE w.step < ${MAX_CARRY_STEPS}
    )
    SELECT a.id::text AS id, (lower(a.effective) AT TIME ZONE 'UTC')::date::text AS from_day
      FROM walk w JOIN allocation a ON a.id = w.id
     WHERE w.step > 0
     ORDER BY w.step DESC
     LIMIT 1`)
  return row ? { id: row.id, from_day: row.from_day } : null
}

// why(invariant): a change of amount cuts one budget into rows, and a top-up counts in full in every UTC month it touches, so no month may be touched by two rows of one top-up; a baseline month takes one row by the month rule, so its rows only must not overlap. The rows are followed by creating event alone, both ways and any number of changes, so the rule holds after dates were pulled apart.
export async function reachesIntoSiblingAmount(tx: Tx, args: { id: string; effective: string }): Promise<boolean> {
  const monthOf = (at: SQL) => sql`COALESCE(date_trunc('month', ${at} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', '-infinity')`
  const endOf = (at: SQL) => sql`COALESCE(${at}, 'infinity')`
  const range = sql`${args.effective}::tstzrange`
  const [row] = await tx.execute<{ hit: boolean }>(sql`
    WITH RECURSIVE family AS (
      SELECT a.id, a.scope_id, a.allocation_kind, a.effective, a.created_event_id
        FROM allocation a
       WHERE a.id = ${args.id}::uuid AND a.scope_type = 'project' AND a.teammate_id IS NULL
      UNION
      SELECT o.id, o.scope_id, o.allocation_kind, o.effective, o.created_event_id
        FROM family f
        JOIN allocation o ON o.scope_type = 'project' AND o.scope_id = f.scope_id
         AND o.allocation_kind = f.allocation_kind AND o.teammate_id IS NULL AND o.id <> f.id
        JOIN audit_event e ON e.event_type = 'allocation-updated' AND e.subject_kind = 'allocation'
         AND ((e.id = o.created_event_id AND e.subject_id = f.id) OR (e.id = f.created_event_id AND e.subject_id = o.id))
    )
    SELECT EXISTS (
      SELECT 1 FROM family o
       WHERE o.id <> ${args.id}::uuid
         AND CASE WHEN o.allocation_kind = 'top-up'
                  THEN ${monthOf(sql`lower(o.effective)`)} < ${endOf(sql`upper(${range})`)}
                   AND ${monthOf(sql`lower(${range})`)} < ${endOf(sql`upper(o.effective)`)}
                  ELSE o.effective && ${range} END
    ) AS hit`)
  return row?.hit === true
}

export function siblingAmountConflict() {
  return createError({
    statusCode: 409,
    statusMessage: 'Another amount of this budget covers part of these dates',
    data: {
      type: 'https://tokenscope.example.com/errors/conflict',
      title: 'Another amount of this budget covers part of these dates',
      status: 409,
      detail:
        'The amount of this budget was changed along the way, and the other amount already covers part of these dates. Reload the page and change that amount instead, or pick dates that stop before the month it begins in.',
    },
  })
}
