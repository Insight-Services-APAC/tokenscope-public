import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { telemetryRecoveryRequest } from '../../../../../drizzle/schema'
import { clientAddress } from '../../../../utils/client-address'

const MAX_INSTANCES = 200

const Body = z.object({
  instanceIds: z.array(z.string().uuid()).min(1).max(MAX_INSTANCES),
  lookbackDays: z.number().int().min(1).max(90),
  reason: z.string().trim().min(1).max(500).optional(),
})

function badRequest(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'Invalid recovery request',
    data: {
      type: 'https://tokenscope.example.com/errors/validation',
      title: 'Invalid recovery request',
      status: 400,
      detail,
    },
  })
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const instanceIds = [...new Set(body.instanceIds)]

  return await withRequestRls(event, async (tx) => {
    const known = await tx.execute<{ instance_id: string }>(sql`
      SELECT instance_id::text AS instance_id
        FROM instance_attestation
       WHERE instance_id IN (${sql.join(instanceIds.map((id) => sql`${id}::uuid`), sql`, `)})
    `)
    const knownSet = new Set([...known].map((r) => r.instance_id))
    const unknown = instanceIds.filter((id) => !knownSet.has(id))
    if (unknown.length > 0) {
      badRequest(
        `these instance ids do not exist, so a recovery scoped to them would report success having read nothing: ${unknown
          .slice(0, 5)
          .join(', ')}${unknown.length > 5 ? ` (+${unknown.length - 5} more)` : ''}`,
      )
    }

    const inflight = await tx.execute<{ id: string; status: string }>(sql`
      SELECT id::text AS id, status FROM telemetry_recovery_request
       WHERE kind = 'operator' AND status IN ('pending', 'running') LIMIT 1
    `)
    const busy = [...inflight][0]
    if (busy) {
      throw createError({
        statusCode: 409,
        statusMessage: 'A telemetry recovery is already in flight',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'A telemetry recovery is already in flight',
          status: 409,
          detail: `Recovery ${busy.id} is ${busy.status}. Wait for it to finish — widened reads are run one at a time so they cannot contend for query budget.`,
        },
      })
    }

    let created: { id: string } | undefined
    try {
      ;[created] = await tx
        .insert(telemetryRecoveryRequest)
        .values({
          instanceIds,
          lookbackDays: body.lookbackDays,
          reason: body.reason ?? null,
          requestedBy: caller.teammateId,
        })
        .returning({ id: telemetryRecoveryRequest.id })
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23505': {
          status: 409,
          title: 'A telemetry recovery is already in flight',
          detail: 'Another recovery was enqueued concurrently. Wait for it to finish and retry.',
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'telemetry-recovery-requested',
      actorTeammateId: caller.teammateId,
      subjectKind: 'telemetry-recovery',
      subjectId: created!.id,
      payload: {
        instance_count: instanceIds.length,
        instance_ids: instanceIds,
        lookback_days: body.lookbackDays,
        reason: body.reason ?? null,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: created!.id,
      status: 'pending',
      instanceCount: instanceIds.length,
      lookbackDays: body.lookbackDays,
      note: 'Enqueued. The telemetry-recovery worker drains it in resumable slices; poll this endpoint (GET) for progress. Accepted does not mean recovered.',
    }
  })
})
