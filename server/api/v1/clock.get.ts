import { defineEventHandler, setHeader } from 'h3'
import { requireAuth } from '../../auth/rbac'
import { withRequestRls } from '../../db/request-rls'
import { fyStartMonth } from '../../db/financial-year'
import { requestClock } from '../../utils/request-clock'
import { withFinancialCalendar, type ServerClockWithFinancial } from '../../../shared/reports/financial-year'

export default defineEventHandler(async (event): Promise<ServerClockWithFinancial> => {
  await requireAuth(event)
  setHeader(event, 'cache-control', 'no-store')
  const clock = requestClock(event)
  const startMonth = await withRequestRls(event, (tx) => fyStartMonth(tx))
  return withFinancialCalendar(clock, startMonth)
})
