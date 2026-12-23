import { createError, defineEventHandler, setHeader } from 'h3'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { auditMicrosoftRead, microsoftAccess, microsoftSeats } from '../../../../m365/microsoft-page'
import { seatsCsv } from '../../../../m365/seat-tree'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const { today } = requestClock(event)
  // why(invariant): one snapshot, so the day in the file's name is the day its counts come from.
  return await withRequestRls(event, async (tx) => {
    const { session } = await microsoftAccess(event, tx)
    const seats = await microsoftSeats(tx, today.slice(0, 7))
    if (!seats) throw createError({ statusCode: 409, statusMessage: 'Conflict', data: { detail: 'Copilot seats have not been read yet.' } })
    const csv = seatsCsv(seats.rows)
    await auditMicrosoftRead(event, tx, session, 'microsoft-seats-exported', { rows: csv.split('\n').length - 2 })
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    // why(invariant): the file names the day the seats were counted, which is an earlier one while the directory cannot be read.
    setHeader(event, 'content-disposition', `attachment; filename="tokenscope-copilot-seats-${seats.licencesReadAt.slice(0, 10)}.csv"`)
    return csv
  }, { isolationLevel: 'repeatable read' })
})
