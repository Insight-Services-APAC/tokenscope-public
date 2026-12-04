import { defineEventHandler, setHeader } from 'h3'
import { requireAuth } from '../../auth/rbac'
import { requestClock } from '../../utils/request-clock'
import type { ServerClock } from '../../../shared/reports/clock'

export default defineEventHandler(async (event): Promise<ServerClock> => {
  await requireAuth(event)
  setHeader(event, 'cache-control', 'no-store')
  return requestClock(event)
})
