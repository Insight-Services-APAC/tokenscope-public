import { defineEventHandler } from 'h3'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { requireAuth } from '../../../auth/rbac'
import { requestClock } from '../../../utils/request-clock'
import { companyMonth } from '../../../m365/company'
import { resolveMicrosoftAccess } from '../../../m365/microsoft-page'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  await requireAuth(event)
  const today = requestClock(event).today
  const month = today.slice(0, 7)
  return await withRequestRls(event, async (tx) => {
    const m = await companyMonth(tx, month, today)
    const fullPage = (await resolveMicrosoftAccess(event, tx)) !== null
    return {
      connected: m.connected,
      month,
      serviceCredits: m.serviceCredits,
      missingDays: m.missingDays.length,
      provisionalDays: m.provisionalDays.length,
      chargeback: m.chargeback,
      seats: m.seats,
      stale: m.reads.some((r) => r.stale),
      canOpenFullPage: fullPage,
    }
  })
})
