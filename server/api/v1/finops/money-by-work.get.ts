import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../db/request-rls'
import { finopsRegion, requireFinops } from '../../../finops/guard'
import { moneyByWork } from '../../../finops/money-by-work'
import { requestClock } from '../../../utils/request-clock'
import type { MoneyByWorkBody } from '../../../../shared/finops/work-kinds'

export default defineEventHandler(async (event): Promise<MoneyByWorkBody> => {
  await requireFinops(event)
  const regionId = await finopsRegion(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => await moneyByWork(tx, clock, regionId))
})
