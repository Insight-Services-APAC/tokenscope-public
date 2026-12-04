import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireReportScope } from '../../../../../auth/report-scope'
import { requireAuth } from '../../../../../utils/auth'
import { withRequestRls } from '../../../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery } from '../../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import {
  resolveFinanceCou,
  fetchAnthropicCharges,
  fetchCopilotPool,
  fetchOverageDrivers,
  lastCompleteMonth,
} from '../../../../../reporting/finance'
import { parsePeoplePage, peoplePageQueryShape } from '../../../../../reporting/engine/people-page'
import { copilotChargebackEnabled } from '../../../../../reports/copilot-mode'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { getValidated } from '../../../../../utils/validated-body'
import { MONTH_REGEX } from '../../../../../utils/period'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  list: z.enum(['anthropic', 'overage']),
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event) => {
  const couId = requireUuidParam(event, 'couId', 'Business Unit id')
  const query = await getValidated(event, Query)
  const peopleReq = parsePeoplePage(query)
  const now = new Date()
  const win = resolveReportWindow(
    { ...query, month: query.month ?? (query.from || query.to ? undefined : lastCompleteMonth(now)) },
    { now },
  )

  const cou = await withRequestRls(event, async (tx) => {
    await requireReportScope(event, tx, 'finance')
    return await resolveFinanceCou(tx, couId)
  })
  const session = await requireAuth(event)

  return await withReportCache(
    event,
    ['finance/people', `cou:${cou.id}`, normalizedQuery(query), identityKey(session)],
    () =>
      withRequestRls(event, async (tx) => {
        if (query.list === 'anthropic') {
          const a = await fetchAnthropicCharges(tx, cou.id, win, peopleReq)
          return { list: query.list, rows: a.charges, people: a.people }
        }
        const pool = await fetchCopilotPool(tx, cou.id, win)
        if (!copilotChargebackEnabled() || pool.overageNetUsd <= 0) {
          return {
            list: query.list,
            rows: [],
            people: { total: 0, totalUsd: 0, matched: 0, restUsd: peopleReq.q ? null : 0, nextCursor: null, checksum: '0' },
          }
        }
        const o = await fetchOverageDrivers(
          tx,
          cou.id,
          win,
          { overageNetUsd: pool.overageNetUsd, poolUsd: pool.poolUsd, seats: pool.seats },
          peopleReq,
        )
        return { list: query.list, rows: o.rows, people: o.people }
      }, { isolationLevel: 'repeatable read' }),
  )
})
