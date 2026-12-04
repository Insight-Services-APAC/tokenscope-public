import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { batchedReads } from '../../../../db/batched-reads'
import { requestClock } from '../../../../utils/request-clock'
import { companyMonth } from '../../../../m365/company'
import { diagnosticSums } from '../../../../m365/diagnostics-sums'
import { personDiagnostics } from '../../../../m365/person-diagnostics'
import { microsoftSigned } from '../../../../billed/billed-unit-reader'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  await requireRole(event, 'platform-admin')
  const today = requestClock(event).today
  return await withRequestRls(event, async (tx) => {
    // why(perf): batchedReads coalesces the concurrent reads onto one connection round trip.
    const btx = batchedReads(tx)
    const [m, perPerson, reconciliation, sums] = await Promise.all([
      companyMonth(btx, today.slice(0, 7), today),
      personDiagnostics(btx, `${today.slice(0, 7)}-01`, today),
      microsoftSigned(btx, today),
      diagnosticSums(btx, today.slice(0, 7)),
    ])
    return {
      connected: m.connected,
      reads: m.reads,
      month: m.month,
      missingDays: m.missingDays,
      provisionalDays: m.provisionalDays.length,
      otherFundingClasses: m.otherFundingClasses,
      serviceMinusFunding: m.serviceMinusFunding,
      sums: m.connected ? sums : { months: [], days: [] },
      seats: m.seats
        ? { readAt: m.seats.readAt, reportRefreshDate: m.seats.reportRefreshDate, licencesReadAt: m.seats.licencesReadAt, namesHidden: m.seats.namesHidden, notInTokenScope: m.seats.notInTokenScope }
        : null,
      perPerson: m.connected ? perPerson : null,
      reconciliation: m.connected ? reconciliation : null,
    }
  })
})
