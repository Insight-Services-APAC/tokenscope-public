import { createError, defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireReportScope } from '../../../../auth/report-scope'
import { requireAuth } from '../../../../utils/auth'
import { withRequestRls } from '../../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery } from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import { fetchFinanceBillCheck, fetchFinanceMicrosoft, lastCompleteMonth } from '../../../../reporting/finance'
import { buildFinanceTrust, fetchFinanceTrustExtras } from '../../../../reporting/finance-trust'
import { codexUsageBetween } from '../../../../ai-budget/forecast-loader'
import { billedSettled } from '../../../../billed/billed-settled'
import { MONTH_REGEX } from '../../../../utils/period'
import { requestClock } from '../../../../utils/request-clock'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

// why(invariant): provider bills, the funding read and the chargeback view are all per month, so a range is accepted only when it is exactly one whole month.
function wholeMonthOf(from: string | undefined, to: string | undefined): string | undefined {
  if (!from && !to) return undefined
  const month = from?.slice(0, 7)
  const ok = Boolean(from && to && month === to.slice(0, 7) && from.endsWith('-01') && resolveReportWindow({ month }, {}).to === to)
  if (!ok) {
    throw createError({ statusCode: 400, statusMessage: 'Bad Request', message: 'The trust check covers one whole month: pass month, or a from and to that span exactly one calendar month.' })
  }
  return month
}

function windowLabel(monthStr: string | null, from: string, to: string): string {
  if (!monthStr) return `${from} to ${to}`
  return new Date(`${monthStr}-01T00:00:00.000Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

// why(rbac): the bill check is whole-company by design, so this route takes no region and never clamps; finance readers hold a report grant, and the links it returns are decided here from the role, never by the page.
export default defineEventHandler(async (event) => {
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const clock = requestClock(event)
  const now = new Date(clock.now)
  const month = query.month ?? wholeMonthOf(query.from, query.to) ?? lastCompleteMonth(now)
  const win = resolveReportWindow({ month }, { now })

  await withRequestRls(event, (tx) => requireReportScope(event, tx, 'finance'))
  const session = await requireAuth(event)
  const start = win.startIso.slice(0, 10)
  const end = win.endIso.slice(0, 10)

  return await withReportCache(
    event,
    ['finance-trust', normalizedQuery(query), identityKey(session)],
    () =>
      withRequestRls(event, async (tx) => {
        const extras = await fetchFinanceTrustExtras(tx, start, end)
        // why(perf): the extras statement already says whether Microsoft is visible, so the bill check skips its own tenant probe and the Microsoft read runs once, only when it is.
        const bill = await fetchFinanceBillCheck(tx, win, { microsoft: false, today: clock.today })
        if (extras.m365On) {
          const microsoft = await fetchFinanceMicrosoft(tx, start, end)
          if (microsoft) bill.microsoft = microsoft
        }
        const settled = await billedSettled(tx, now, { from: start, to: end })
        const codex = bill.openai ? null : await codexUsageBetween(tx, start, end)
        return {
          ...buildFinanceTrust({
            windowLabel: windowLabel(win.monthStr, win.from, win.to),
            today: clock.today,
            bill,
            settled,
            extras,
            role: session.role,
            openaiUnread: codex !== null && (codex.usd !== 0 || codex.unpriced),
          }),
        }
      }),
  )
})
