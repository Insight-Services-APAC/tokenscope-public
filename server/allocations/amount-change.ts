import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Tx = PostgresJsDatabase<typeof schema>

export type AmountChangePlan = 'in-place' | 'split' | 'closed' | 'later'

export interface AmountChangeFacts {
  poolRow: boolean
  amountChanged: boolean
  coversClosedMonth: boolean
  newStartsAfterMonth: boolean
  newEndsAfterMonthStart: boolean
}

// why(invariant): a project budget is an amount a month, so a new amount on a pool row that covers a past month, by its stored or its new From, takes effect from this UTC month's start: the row keeps its old amount up to then and a new row carries the new one.
// why(invariant): a dates-only edit stays in place, and so does a new amount on a row whose stored and new From are both this month or later, as neither puts the new amount on a closed month; a new amount whose range ends by this month's start would change only closed months, and one whose range starts after this month would leave the months between unsaid, so both are refused.
export function amountChangePlan(f: AmountChangeFacts): AmountChangePlan {
  if (!f.poolRow || !f.amountChanged || !f.coversClosedMonth) return 'in-place'
  if (f.newStartsAfterMonth) return 'later'
  return f.newEndsAfterMonthStart ? 'split' : 'closed'
}

export interface AmountChangeRead {
  plan: AmountChangePlan
  kept: string | null
  carried: string | null
  source: string
  isPinned: boolean
}

// why(invariant): the facts are read from the stored row, never from the client's copy of it; a NULL (an empty or unbounded comparison) reads as false, so an unknown start never splits a row.
// why(invariant): a From moved into this month says when the new amount starts, not that the closed months had no budget, so the kept row runs from its stored start, and never past its stored end; a From moved within the closed months moves the kept row's start, unless it is past the stored end: a budget that had ended gains no closed month from a later To.
export async function readAmountChange(
  tx: Tx,
  args: { id: string; scopeType: string; poolRow: boolean; budgetUsd: string; effective: string; monthStart: string },
): Promise<AmountChangeRead> {
  const [row] = await tx.execute<{
    amount_changed: boolean | null
    covers_closed: boolean | null
    new_starts_later: boolean | null
    new_ends_after: boolean | null
    kept: string | null
    carried: string | null
    source: string
    is_pinned: boolean
  }>(sql`
    SELECT ${args.budgetUsd}::numeric <> a.budget_usd AS amount_changed,
           (lower_inf(a.effective) OR lower(a.effective) < ${args.monthStart}::timestamptz
            OR lower(${args.effective}::tstzrange) < ${args.monthStart}::timestamptz) AS covers_closed,
           lower(${args.effective}::tstzrange) >= (${args.monthStart}::timestamptz AT TIME ZONE 'UTC' + interval '1 month') AT TIME ZONE 'UTC' AS new_starts_later,
           upper(${args.effective}::tstzrange) > ${args.monthStart}::timestamptz AS new_ends_after,
           CASE WHEN lower(${args.effective}::tstzrange) < LEAST(upper(a.effective), ${args.monthStart}::timestamptz)
                THEN tstzrange(lower(${args.effective}::tstzrange), LEAST(upper(a.effective), ${args.monthStart}::timestamptz), '[)')::text
                WHEN lower_inf(a.effective) OR lower(a.effective) < ${args.monthStart}::timestamptz
                THEN tstzrange(lower(a.effective), LEAST(upper(a.effective), ${args.monthStart}::timestamptz), '[)')::text END AS kept,
           CASE WHEN upper(${args.effective}::tstzrange) > ${args.monthStart}::timestamptz
                THEN tstzrange(${args.monthStart}::timestamptz, upper(${args.effective}::tstzrange), '[)')::text END AS carried,
           a.source, a.is_pinned
      FROM allocation a
     WHERE a.id = ${args.id}::uuid AND a.scope_type = ${args.scopeType}
  `)
  if (!row) throw createError({ statusCode: 404, statusMessage: 'Allocation not found' })
  const plan = amountChangePlan({
    poolRow: args.poolRow,
    amountChanged: row.amount_changed === true,
    coversClosedMonth: row.covers_closed === true,
    newStartsAfterMonth: row.new_starts_later === true,
    newEndsAfterMonthStart: row.new_ends_after === true,
  })
  return { plan, kept: row.kept, carried: row.carried, source: row.source, isPinned: row.is_pinned }
}

export function closedMonthsOnly() {
  return createError({
    statusCode: 409,
    statusMessage: 'This budget ends before this month',
    data: {
      type: 'https://tokenscope.example.com/errors/conflict',
      title: 'This budget ends before this month',
      status: 409,
      detail:
        'A new amount takes effect from the start of this month, and this budget has ended by then, so it would change only months that have closed. Past months keep the budget they had: set a budget from this month instead.',
    },
  })
}

export function startsInLaterMonth() {
  return createError({
    statusCode: 409,
    statusMessage: 'A new amount starts this month',
    data: {
      type: 'https://tokenscope.example.com/errors/conflict',
      title: 'A new amount starts this month',
      status: 409,
      detail:
        'A new amount on a budget that is already running starts this month, and From is in a later month. To change the amount later, end this budget where the new amount begins, then set a new budget from there.',
    },
  })
}

// why(invariant): the old row ends at the month start with its amount unchanged and a new row of the same kind carries the new amount from there to the requested end, both under the one audit event; the per-person split rows of a baseline hang off it by an equal range, so they are cut and carried the same way with their own amounts.
// why(invariant): the old row is shortened before any new row is written, so the no-overlap constraint on baselines sees two ranges that meet at the month start and never overlap.
export async function continueFromMonth(
  tx: Tx,
  args: {
    id: string
    scopeId: string
    kind: string
    beforeEffective: string
    budgetUsd: string
    read: AmountChangeRead
    actorTeammateId: string
    auditEventId: string
    carriedId: string
  },
): Promise<void> {
  const { read } = args
  await tx.execute(sql`
    UPDATE allocation SET effective = ${read.kept}::tstzrange, audit_event_id = ${args.auditEventId}::uuid
     WHERE id = ${args.id}::uuid AND scope_type = 'project'
  `)
  await tx.execute(sql`
    INSERT INTO allocation
      (id, scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, created_by, audit_event_id, created_event_id, source, is_pinned)
    VALUES
      (${args.carriedId}::uuid, 'project', ${args.scopeId}::uuid, NULL, ${args.budgetUsd}::numeric, ${read.carried}::tstzrange, ${args.kind},
       ${args.actorTeammateId}::uuid, ${args.auditEventId}::uuid, ${args.auditEventId}::uuid, ${read.source}, ${read.isPinned})
  `)
  if (args.kind !== 'baseline') return
  const moved = await tx.execute<{ id: string }>(sql`
    UPDATE allocation SET effective = ${read.kept}::tstzrange, audit_event_id = ${args.auditEventId}::uuid
     WHERE scope_type = 'project' AND scope_id = ${args.scopeId}::uuid
       AND teammate_id IS NOT NULL AND allocation_kind = 'baseline'
       AND effective = ${args.beforeEffective}::tstzrange
    RETURNING id::text AS id
  `)
  const ids = [...moved].map((r) => r.id)
  if (ids.length === 0) return
  await tx.execute(sql`
    INSERT INTO allocation
      (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, created_by, audit_event_id, created_event_id, source, is_pinned)
    SELECT scope_type, scope_id, teammate_id, budget_usd, ${read.carried}::tstzrange, allocation_kind,
           ${args.actorTeammateId}::uuid, ${args.auditEventId}::uuid, ${args.auditEventId}::uuid, source, is_pinned
      FROM allocation
     WHERE id = ANY(${sql.param(ids)}::uuid[])
  `)
}
