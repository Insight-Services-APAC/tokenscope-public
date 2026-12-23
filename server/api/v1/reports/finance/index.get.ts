import { defineEventHandler, getValidatedQuery } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireReportScope } from '../../../../auth/report-scope'
import { requireAuth } from '../../../../utils/auth'
import { withRequestRls } from '../../../../db/request-rls'
import {
  withReportCache,
  identityKey,
  normalizedQuery,
} from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import {
  fetchFinanceBillCheck,
  fetchFinanceCous,
  fetchFinanceExemptGap,
  lastCompleteMonth,
  HOMING_NOTE,
} from '../../../../reporting/finance'
import { fetchFinanceOpenAi } from '../../../../reporting/finance-openai'
import { fetchFinanceChangedSinceRecorded } from '../../../../reporting/finance-recorded'
import { providerStatesForWindow } from '../../../../reports/settling'
import { reportCoverageMeta } from '../../../../reports/coverage-meta'
import { usageCountedThroughSql, usageFreshnessAt } from '../../../../usage/usage-freshness'
import { copilotChargebackEnabled, copilotFinanceMode } from '../../../../reports/copilot-mode'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import { requestClock } from '../../../../utils/request-clock'
import { COPILOT_UNCLASSIFIED_LANE } from '../../../../../shared/usage/github-surface'
import type { ReportMeta } from '../../../../../shared/reports/types'
import { unitDailyLive } from '../../../../usage/m365-lane'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  region: z.string().uuid().optional(),
})

export default defineEventHandler(async (event) => {
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const clock = requestClock(event)
  const now = new Date(clock.now)
  const win = resolveReportWindow(
    { ...query, month: query.month ?? (query.from || query.to ? undefined : lastCompleteMonth(now)) },
    { now },
  )
  const metaMonth = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const copilotChargeback = copilotChargebackEnabled()
  const region = query.region ?? null

  await withRequestRls(event, (tx) => requireReportScope(event, tx, 'finance'))
  const session = await requireAuth(event)

  return await withReportCache(
    event,
    ['finance', normalizedQuery(query), identityKey(session)],
    () => withRequestRls(event, async (tx) => {
    const [asOf] = [
      ...(await tx.execute<{ as_of: string | null; counted_through: string | null }>(sql`
        SELECT (SELECT to_char(MAX(day), 'YYYY-MM-DD')
                  FROM ${unitDailyLive} AS usage_unit_daily
                 WHERE day >= ${win.startIso.slice(0, 10)}::date
                   AND day <  ${win.endIso.slice(0, 10)}::date) AS as_of,
               ${usageCountedThroughSql} AS counted_through`)),
    ]
    const usageFreshness = usageFreshnessAt(asOf?.counted_through ?? null, now)
    const billCheck = await fetchFinanceBillCheck(tx, win, { today: clock.today })
    const openai = await fetchFinanceOpenAi(tx, win, billCheck, { copilotChargeback, today: clock.today })
    const cous = await fetchFinanceCous(tx, win, { copilotChargeback, region })
    const exemptGap = await fetchFinanceExemptGap(tx, win, { region })
    // why(invariant): only a single calendar month can have been recorded, and the stored record is compared with the cous above, the same reader and region the table shows.
    const changedSinceRecorded = win.isMonth
      ? await fetchFinanceChangedSinceRecorded(tx, metaMonth, cous, { copilotChargeback, region })
      : null
    const [regionRow] = region
      ? [...(await tx.execute<{ display_name: string }>(sql`
          SELECT display_name FROM region WHERE id = ${region}::uuid`))]
      : []

    const meta: ReportMeta = {
      month: metaMonth,
      monthFloor: metaMonth,
      asOfDate: asOf?.as_of ?? null,
      providerStates: providerStatesForWindow(win, now),
      coverage: await reportCoverageMeta(tx),
      usageFreshness,
      scope: 'finance',
      ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
    }

    return {
      meta,
      billCheck,
      ...(openai ? { openai } : {}),
      cous,
      copilot: {
        mode: copilotFinanceMode(),
        pending: !copilotChargeback,
        unclassifiedWarning:
          copilotChargeback &&
          (billCheck.copilotLanes.find((l) => l.lane === COPILOT_UNCLASSIFIED_LANE)?.usd ?? 0) > 0,
      },
      exemptGap,
      changedSinceRecorded,
      region,
      regionName: regionRow?.display_name ?? null,
      homingNote: HOMING_NOTE,
    }
    }),
  )
})
