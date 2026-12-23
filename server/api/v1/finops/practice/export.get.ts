import { createError, defineEventHandler, getHeader, setHeader } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { finopsRegion, requireFinops } from '../../../../finops/guard'
import { practice } from '../../../../finops/practice'
import { practiceCsv } from '../../../../finops/practice-csv'
import { clientAddress } from '../../../../utils/client-address'
import { requestClock } from '../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  const caller = await requireFinops(event)
  const regionId = await finopsRegion(event)
  return await withRequestRls(event, async (tx) => {
    const body = await practice(tx, requestClock(event), regionId)
    const day = body.clock.day
    if (!day) {
      throw createError({ statusCode: 409, statusMessage: 'Conflict', data: { detail: 'There are no practice figures to export yet.' } })
    }
    const csv = practiceCsv(body)
    await recordAuditEvent(tx, {
      eventType: 'finops-practice-exported',
      actorTeammateId: caller.teammateId,
      payload: { day, regionId, rows: csv.split('\n').length - 2 },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    setHeader(event, 'content-disposition', `attachment; filename="tokenscope-practice-${day}.csv"`)
    return csv
  })
})
