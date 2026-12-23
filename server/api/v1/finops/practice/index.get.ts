import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { finopsRegion, requireFinops } from '../../../../finops/guard'
import { practice } from '../../../../finops/practice'
import { requestClock } from '../../../../utils/request-clock'
import type { PracticeBody } from '../../../../../shared/finops/practice'

export default defineEventHandler(async (event): Promise<PracticeBody> => {
  await requireFinops(event)
  const regionId = await finopsRegion(event)
  return await withRequestRls(event, (tx) => practice(tx, requestClock(event), regionId))
})
