import { defineEventHandler, setHeader } from 'h3'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { requestClock } from '../../../utils/request-clock'
import { microsoftAccess, microsoftPage } from '../../../m365/microsoft-page'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const clock = requestClock(event)
  // why(security): the body changes with the caller's grants, so no cache may keep it.
  setHeader(event, 'cache-control', 'no-store')
  return await withRequestRls(event, async (tx) => {
    const access = await microsoftAccess(event, tx)
    return await microsoftPage(tx, access, { today: clock.today, now: clock.now })
  })
})
