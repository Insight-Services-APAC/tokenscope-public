import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { getValidated } from '../../../../utils/validated-body'
import { requestClock } from '../../../../utils/request-clock'
import { MONTH_REGEX } from '../../../../utils/period'
import { DATE_REGEX, resolveReportWindow } from '../../../../reporting/params'
import { myM365Usage } from '../../../../m365/my-usage'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const session = await requireAuth(event)
  const q = await getValidated(event, Query)
  const clock = requestClock(event)
  const w = resolveReportWindow(q, { now: new Date(clock.now) })
  return await withRequestRls(event, async (tx) => ({
    today: clock.today,
    ...(await myM365Usage(tx, session.teammateId, { from: w.from, to: w.to }, clock.today)),
  }))
})
