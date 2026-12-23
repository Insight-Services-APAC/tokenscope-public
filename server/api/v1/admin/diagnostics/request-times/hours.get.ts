import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { readRouteHours } from '../../../../../observability/request-times'
import { getValidated } from '../../../../../utils/validated-body'
import type { RouteHoursResponse } from '../../../../../../shared/observability/request-times'

const QuerySchema = z.object({ route: z.string().min(1).max(300) })

export default defineEventHandler(async (event): Promise<RouteHoursResponse> => {
  await requireRole(event, 'platform-admin')
  const { route } = await getValidated(event, QuerySchema)
  // why(invariant): these rows carry the server's own time, so a pinned demo clock does not apply to them.
  const now = new Date()
  return { generatedAt: now.toISOString(), route, hours: await withRequestRls(event, (tx) => readRouteHours(tx, route, now)) }
})
