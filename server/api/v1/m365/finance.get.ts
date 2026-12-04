import { defineEventHandler, createError } from 'h3'
import { getValidated } from '../../../utils/validated-body'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { requireReportScope } from '../../../auth/report-scope'
import { requestClock } from '../../../utils/request-clock'
import { companyMonth } from '../../../m365/company'
import { M365MonthQuery } from '../../../../shared/schemas/m365'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const q = await getValidated(event, M365MonthQuery)
  const today = requestClock(event).today
  const month = q.month ?? today.slice(0, 7)
  if (month > today.slice(0, 7)) throw createError({ statusCode: 400, statusMessage: 'Bad Request', data: { detail: 'That month has not started.' } })
  return await withRequestRls(event, async (tx) => {
    await requireReportScope(event, tx, 'finance')
    const m = await companyMonth(tx, month, today)
    const { reads, ...rest } = m
    return { ...rest, stale: reads.filter((r) => r.stale).map((r) => r.read) }
  })
})
