import { createError, defineEventHandler, getHeader, setResponseStatus } from 'h3'
import { consola } from 'consola'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { getWorkerDb } from '../../../../db/worker-db'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { dispatchWorker } from '../../../../workers/dispatch'
import { getWorker } from '../../../../workers/registry'
import { clientAddress } from '../../../../utils/client-address'

// why(invariant): dryRun makes this run record verdicts and never retire a month, whatever PROVIDER_LANE_ARCHIVE_ENABLED says; that is why the archiver is not on the one-click run list.
export default defineEventHandler(async (event) => {
  // why(rbac): the provider lane spans every region with no region column, so only a platform admin checks it.
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const entry = getWorker('archive-provider-lane')
  if (!entry) throw createError({ statusCode: 404, statusMessage: 'Unknown worker: archive-provider-lane' })

  await withRequestRls(event, (tx) =>
    recordAuditEvent(tx, {
      eventType: 'admin-run-worker',
      actorTeammateId: caller.teammateId,
      subjectKind: 'worker',
      payload: { worker: entry.name, trigger: 'ui', dryRun: true },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    }),
  )

  let runId: string | null = null
  const run = dispatchWorker(await getWorkerDb(), entry, { dryRun: true }, (id) => {
    runId = id
  })
  const quick = await Promise.race([
    run.then((r) => ({ done: true as const, r })),
    new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), QUICK_ANSWER_MS)),
  ])
  if (quick.done) return quick.r
  // why(invariant): a check outlives the gateway's wait; it carries on here, holding the dispatch lock, and the page follows this run id to its end
  run.catch((err: unknown) => consola.warn('[provider-retention] the check failed:', err instanceof Error ? err.message : err))
  setResponseStatus(event, 202)
  return { started: true, runId }
})

const QUICK_ANSWER_MS = 5_000
