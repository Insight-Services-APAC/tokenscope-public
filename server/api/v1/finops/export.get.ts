import { createError, defineEventHandler, getHeader, setHeader } from 'h3'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { focusCsv } from '../../../finops/focus-csv'
import { finopsRegion, requireFinops } from '../../../finops/guard'
import { opportunities } from '../../../finops/opportunities'
import { clientAddress } from '../../../utils/client-address'
import { requestClock } from '../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  const caller = await requireFinops(event)
  const regionId = await finopsRegion(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => {
    const { body, people, licence } = await opportunities(tx, clock, regionId, { forExport: true })
    const leverDay = body.clock.leverDay
    if (!leverDay) {
      throw createError({ statusCode: 409, statusMessage: 'Conflict', data: { detail: 'There are no savings figures to export yet.' } })
    }
    const csv = focusCsv({ leverDay, rows: people, licence, peoplePending: body.peoplePending })
    // why(security): the export names people, so it is recorded like an opening, so every named read leaves an audit row.
    await recordAuditEvent(tx, {
      eventType: 'finops-exported',
      actorTeammateId: caller.teammateId,
      payload: { leverDay, regionId, rows: csv.split('\n').length - 2 - (body.peoplePending > 0 ? 1 : 0) },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    setHeader(event, 'content-disposition', `attachment; filename="tokenscope-finops-savings-${leverDay}.csv"`)
    return csv
  })
})
