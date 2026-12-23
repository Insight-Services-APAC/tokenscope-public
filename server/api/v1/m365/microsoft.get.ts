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
  // why(invariant): the hourly seat read can commit between two statements, so the date, the counts and the history are read from one snapshot.
  return await withRequestRls(event, async (tx) => {
    await microsoftAccess(event, tx)
    return await microsoftPage(tx, { today: clock.today, now: clock.now })
  }, { isolationLevel: 'repeatable read' })
})
