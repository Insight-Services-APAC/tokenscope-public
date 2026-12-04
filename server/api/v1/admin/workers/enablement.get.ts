import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { WORKERS, workerVisible } from '../../../../workers/registry'
import { previewSwitches } from '../../../../db/preview-features'
import { listWorkerEnablement } from '../../../../workers/enablement'
import { unscheduledReason } from '../../../../../shared/workers/unscheduled'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')

  return withRequestRls(event, async (db) => {
    const explicit = new Map((await listWorkerEnablement(db)).map((r) => [r.workerName, r]))
    const switches = await previewSwitches(db)
    return {
      workers: WORKERS.filter((w) => workerVisible(w, switches)).map((w) => {
        const row = explicit.get(w.name)
        const noCronReason = unscheduledReason(w.name)
        return {
          name: w.name,
          description: w.description,
          scheduled: noCronReason === null,
          unscheduledReason: noCronReason,
          recommendedCron: noCronReason === null ? w.recommendedCron : null,
          enabled: row ? row.enabled : true,
          reason: row?.reason ?? null,
          updatedAt: row?.updatedAt ?? null,
          explicit: Boolean(row),
        }
      }),
    }
  })
})
