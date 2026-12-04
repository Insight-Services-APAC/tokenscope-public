import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { findAttributionGaps } from '../../../../workers/attribution-gap'
import { classifyProbeError } from '../../../../utils/redact-probe-error'

const querySchema = z.object({
  gapHours: z.coerce.number().positive().max(24 * 90).optional(),
  liveHours: z.coerce.number().positive().max(24 * 90).optional(),
})

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const q = await getValidatedQuery(event, (v) => querySchema.parse(v))

  return withRequestRls(event, async (db) => {
    try {
      const instances = await findAttributionGaps(db, {
        gapHours: q.gapHours,
        liveHours: q.liveHours,
        regionId: session.role === 'admin' ? session.regionId : null,
      })
      return {
        reachable: true,
        gapHours: q.gapHours ?? null,
        liveHours: q.liveHours ?? null,
        count: instances.length,
        instances,
      }
    } catch (err) {
      const { reason, correlationId } = classifyProbeError(err, 'diagnostics:attribution-gaps')
      return {
        reachable: false,
        error: reason,
        errorCorrelationId: correlationId,
        count: 0,
        instances: [],
      }
    }
  })
})
