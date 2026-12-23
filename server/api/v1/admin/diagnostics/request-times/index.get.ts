import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { readRequestTimes } from '../../../../../observability/request-times'
import type { RequestTimesResponse } from '../../../../../../shared/observability/request-times'

export default defineEventHandler(async (event): Promise<RequestTimesResponse> => {
  await requireRole(event, 'platform-admin')
  // why(invariant): these rows carry the server's own time, so a pinned demo clock does not apply to them.
  const now = new Date()
  const read = await withRequestRls(event, (tx) => readRequestTimes(tx, now))
  return { generatedAt: now.toISOString(), recording: process.env.NUXT_SERVER_TIMING !== 'off', ...read }
})
