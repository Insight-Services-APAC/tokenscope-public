import { defineEventHandler, getValidatedQuery, getRouterParam, createError } from 'h3'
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
  resolveFinanceCou,
  fetchAnthropicCharges,
  fetchOpenAiUnitCharge,
  fetchCopilotPool,
  fetchFinanceProjectOverlay,
  fetchOverageDrivers,
  lastCompleteMonth,
  HOMING_NOTE,
} from '../../../../reporting/finance'
import { providerStatesForWindow } from '../../../../reports/settling'
import { reportCoverageMeta } from '../../../../reports/coverage-meta'
import { copilotChargebackEnabled, copilotFinanceMode } from '../../../../reports/copilot-mode'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import type { ReportMeta } from '../../../../../shared/reports/types'
import { addCharges, incompleteFlag, knownCharge } from '../../../../usage/spend/charge'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export default defineEventHandler(async (event) => {
  const couIdResult = z.string().uuid().safeParse(getRouterParam(event, 'couId'))
  if (!couIdResult.success) {
    throw createError({ statusCode: 400, statusMessage: 'invalid Business Unit id' })
  }
  const couId = couIdResult.data
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const now = new Date()
  const win = resolveReportWindow(
    { ...query, month: query.month ?? (query.from || query.to ? undefined : lastCompleteMonth(now)) },
    { now },
  )
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const copilotChargeback = copilotChargebackEnabled()

  const cou = await withRequestRls(event, async (tx) => {
    await requireReportScope(event, tx, 'finance')
    return await resolveFinanceCou(tx, couId)
  })
  const session = await requireAuth(event)

  return await withReportCache(
    event,
    ['finance/drill', `cou:${cou.id}`, normalizedQuery(query), identityKey(session)],
    () => withRequestRls(event, async (tx) => {
    const anthropic = await fetchAnthropicCharges(tx, cou.id, win)
    const pool = await fetchCopilotPool(tx, cou.id, win)
    const projectOverlay = await fetchFinanceProjectOverlay(tx, cou.id, win, anthropic.totalUsd)

    const overageDrivers =
      copilotChargeback && pool.overageNetUsd > 0
        ? await fetchOverageDrivers(tx, cou.id, win, {
            overageNetUsd: pool.overageNetUsd,
            poolUsd: pool.poolUsd,
            seats: pool.seats,
          })
        : null

    const copilotChargeableUsd = pool.licenseNetUsd + pool.overageNetUsd
    const openai = await fetchOpenAiUnitCharge(tx, cou.id, win)
    const chargeable = addCharges(
      knownCharge(anthropic.totalUsd),
      openai && { usd: openai.chargeUsd, complete: openai.complete },
      knownCharge(copilotChargeback ? copilotChargeableUsd : 0),
    )

    const meta: ReportMeta = {
      month,
      monthFloor: month,
      asOfDate: null,
      providerStates: providerStatesForWindow(win, now),
      coverage: await reportCoverageMeta(tx),
      scope: 'finance',
      ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
    }

    return {
      meta,
      cou: { id: cou.id, code: cou.code, displayName: cou.displayName, regionCode: cou.regionCode },
      anthropicCharges: anthropic.charges,
      anthropicPeople: anthropic.people,
      anthropicChargeableUsd: anthropic.totalUsd,
      copilot: {
        mode: copilotFinanceMode(),
        pending: !copilotChargeback,
        pooledLines: copilotChargeback ? pool.lines : null,
        poolUtilisation: copilotChargeback ? null : pool.utilisation,
        chargeableUsd: copilotChargeback ? copilotChargeableUsd : null,
        licenseNetUsd: pool.licenseNetUsd,
        overageNetUsd: pool.overageNetUsd,
        unclassifiedNetUsd: pool.unclassifiedNetUsd,
        unsettled: copilotChargeback && pool.unsettled,
      },
      ...(openai ? { openai } : {}),
      chargeableUsd: chargeable.usd,
      ...incompleteFlag(chargeable),
      projectOverlay,
      projectHeadlineUsd: anthropic.totalUsd,
      overageDrivers,
      homingNote: HOMING_NOTE,
    }
    }, { isolationLevel: 'repeatable read' }),
  )
})
