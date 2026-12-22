import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { allocation } from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { advisoryXactLock } from '../db/advisory-lock'
import { carriedOnBy } from './carried-budget'
import { translatePgConstraintError } from '../utils/pg-constraint-error'
import { MAX_LIVE_TOPUPS_PER_PROJECT, TOPUP_CAP_RECENT_DAYS } from '../utils/allocation-validation'

type Tx = PostgresJsDatabase<typeof schema>

export interface AppendTopupInput {
  projectId: string
  focusedAllocationId: string
  budgetUsd: string
  effective: string
  actorTeammateId: string
  at: string
  reason: string | null
  context?: Record<string, unknown>
  ipAddress: string | null
  userAgent: string | null
}

export async function appendProjectTopup(
  tx: Tx,
  input: AppendTopupInput,
): Promise<{ id: string; auditEventId: string }> {
  await tx.execute(advisoryXactLock('allocationTopup', input.projectId))
  // why(invariant): a top-up whose amount was changed is one top-up held as two rows, so the ended row a later one carries on is not counted again.
  const [held] = await tx.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n FROM allocation a
    JOIN audit_event ae ON ae.id = a.audit_event_id
    WHERE a.scope_type = 'project' AND a.scope_id = ${input.projectId}::uuid
      AND a.allocation_kind = 'top-up'
      AND (upper(a.effective) > ${input.at}::timestamptz
           OR ae.ts_recorded > now() - make_interval(days => ${TOPUP_CAP_RECENT_DAYS}))
      AND NOT EXISTS (
        SELECT 1 FROM allocation c JOIN audit_event e ON e.id = c.created_event_id
         WHERE ${carriedOnBy('a', 'c', 'e')})
  `)
  if ((held?.n ?? 0) >= MAX_LIVE_TOPUPS_PER_PROJECT) {
    throw createError({
      statusCode: 409,
      statusMessage: `This project already has ${MAX_LIVE_TOPUPS_PER_PROJECT} active or recent top-ups, the most allowed. Wait for one to end, or raise the baseline instead.`,
    })
  }

  const evt = await recordAuditEvent(tx, {
    eventType: 'allocation-topup-added',
    actorTeammateId: input.actorTeammateId,
    subjectKind: 'allocation',
    subjectId: input.focusedAllocationId,
    payload: {
      after: {
        budget_usd: input.budgetUsd,
        effective: input.effective,
        allocation_kind: 'top-up',
      },
      context: {
        focused_allocation_id: input.focusedAllocationId,
        scope_type: 'project',
        scope_id: input.projectId,
        reason: input.reason,
        ...input.context,
      },
    },
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
  })

  let topup: { id: string } | undefined
  try {
    ;[topup] = await tx
      .insert(allocation)
      .values({
        scopeType: 'project',
        scopeId: input.projectId,
        budgetUsd: input.budgetUsd,
        effective: input.effective,
        allocationKind: 'top-up',
        createdBy: input.actorTeammateId,
        auditEventId: evt.id,
        createdEventId: evt.id,
        source: 'manual',
        isPinned: true,
      })
      .returning({ id: allocation.id })
  } catch (err: unknown) {
    translatePgConstraintError(err, {
      '23P01': {
        title: 'Could not append the top-up',
        detail:
          'A concurrent write conflicted with this top-up. Reload the allocation and try again.',
      },
    })
  }
  return { id: topup!.id, auditEventId: evt.id }
}
