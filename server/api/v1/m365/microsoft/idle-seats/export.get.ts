import { createError, defineEventHandler, setHeader } from 'h3'
import { requireM365Preview } from '../../../../../m365/gate'
import { withRequestRls } from '../../../../../db/request-rls'
import { requestClock } from '../../../../../utils/request-clock'
import { csvEscape } from '../../../../../utils/csv-escape'
import { connectedTenant } from '../../../../../m365/tenant'
import { idleSeats } from '../../../../../m365/seats'
import { EVERY_PERSON } from '../../../../../reporting/engine/people-page'
import { auditMicrosoftRead, microsoftAccess } from '../../../../../m365/microsoft-page'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => {
    const { session } = await microsoftAccess(event, tx)
    if ((await connectedTenant(tx)) === null) {
      throw createError({ statusCode: 409, statusMessage: 'Conflict', data: { detail: 'Microsoft 365 is not connected.' } })
    }
    const page = await idleSeats(tx, null, EVERY_PERSON)
    await auditMicrosoftRead(event, tx, session, 'microsoft-idle-seats-exported', { people: page.people.length })
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    setHeader(event, 'content-disposition', `attachment; filename="tokenscope-idle-copilot-seats-${clock.today}.csv"`)
    return (
      [
        'name,email,business_unit,last_activity',
        ...page.people.map((p) => [csvEscape(p.name), csvEscape(p.email ?? ''), csvEscape(p.unitName ?? ''), csvEscape(p.lastActivity ?? '')].join(',')),
      ].join('\n') + '\n'
    )
  })
})
