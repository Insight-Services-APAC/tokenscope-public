import { defineEventHandler, setHeader } from 'h3'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { microsoftAccess } from '../../../../m365/microsoft-page'
import { microsoftCredits } from '../../../../m365/microsoft-credits'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const { today } = requestClock(event)
  setHeader(event, 'cache-control', 'no-store')
  return await withRequestRls(event, async (tx) => {
    await microsoftAccess(event, tx)
    return await microsoftCredits(tx, today)
  })
})
