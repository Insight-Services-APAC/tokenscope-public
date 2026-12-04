import { isPreviewOn } from '../../../../../db/preview-features'
import { createError, defineEventHandler, getRouterParam, getHeader } from 'h3'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { getWorkerDb } from '../../../../../db/worker-db'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { dispatchWorker } from '../../../../../workers/dispatch'
import { getWorker, UI_TRIGGERABLE_WORKERS } from '../../../../../workers/registry'
import { clientAddress } from '../../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  // why(rbac): a forced run reconciles all scopes, which exceeds a region admin's scope.
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)

  const name = getRouterParam(event, 'name')
  if (!name) {
    throw createError({ statusCode: 400, statusMessage: 'Missing worker name' })
  }
  if (!UI_TRIGGERABLE_WORKERS.has(name)) {
    throw createError({ statusCode: 404, statusMessage: `Worker '${name}' is not available to run from the UI.` })
  }
  const entry = getWorker(name)
  if (!entry) {
    throw createError({ statusCode: 404, statusMessage: `Unknown worker: ${name}` })
  }
  if (entry.preview && !(await isPreviewOn(await getWorkerDb(), entry.preview))) {
    throw createError({ statusCode: 404, statusMessage: `Unknown worker: ${name}` })
  }

  const db = await getWorkerDb()
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  await withRequestRls(event, (tx) =>
    recordAuditEvent(tx, {
      eventType: 'admin-run-worker',
      actorTeammateId: caller.teammateId,
      subjectKind: 'worker',
      payload: { worker: name, trigger: 'ui' },
      ipAddress: ip,
      userAgent: ua,
    }),
  )

  return dispatchWorker(db, entry)
})
