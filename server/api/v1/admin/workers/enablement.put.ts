import { defineEventHandler, createError, getHeader } from 'h3'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { WORKERS, workerVisible } from '../../../../workers/registry'
import { previewSwitches } from '../../../../db/preview-features'
import { setWorkerEnabled } from '../../../../workers/enablement'
import { isWorkerScheduled } from '../../../../../shared/workers/unscheduled'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { clientAddress } from '../../../../utils/client-address'

const bodySchema = z.object({
  workerName: z.string().min(1),
  enabled: z.boolean(),
  reason: z.string().min(1).max(500).optional(),
})

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  // why(rbac): disabling a worker stops attribution and alerting for every region, so it is not region-scoped.
  const session = await requireRole(event, 'platform-admin')
  const body = await readValidated(event, bodySchema)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const switches = await withRequestRls(event, (tx) => previewSwitches(tx))
  if (!WORKERS.some((w) => w.name === body.workerName && workerVisible(w, switches))) {
    throw createError({ statusCode: 400, statusMessage: `Unknown worker '${body.workerName}'` })
  }
  if (!isWorkerScheduled(body.workerName)) {
    throw createError({
      statusCode: 400,
      statusMessage: `Worker '${body.workerName}' has no scheduled job, so enabling or disabling it has no effect`,
    })
  }
  if (!body.enabled && !body.reason) {
    throw createError({ statusCode: 400, statusMessage: 'A reason is required when disabling a worker' })
  }

  return withRequestRls(event, async (db) => {
    await setWorkerEnabled(db, {
      workerName: body.workerName,
      enabled: body.enabled,
      reason: body.reason ?? null,
      updatedBy: session.teammateId,
    })
    await recordAuditEvent(db, {
      eventType: body.enabled ? 'worker-enabled' : 'worker-disabled',
      actorTeammateId: session.teammateId,
      subjectKind: 'worker',
      payload: { worker: body.workerName, reason: body.reason ?? null },
      ipAddress: ip,
      userAgent: ua,
    })
    return { workerName: body.workerName, enabled: body.enabled, reason: body.reason ?? null }
  })
})
