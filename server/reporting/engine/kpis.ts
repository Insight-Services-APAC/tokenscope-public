import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { isMonthAlignedWindow, momPaceWindow, type UsageWindow } from '../params'
import { monthKeyUtc, monthRangeUtc, type MonthRangeUtc } from '../../utils/period'
import { reportMonthFloor } from '../month-floor'
import { scopeSql, type FinanceScope, type UsageScope, rollupFrom } from './scope'
import { billRowsSql, NOT_POOLED } from '../../usage/spend/billed'
import { addCharges, chargeOf, incompleteFlag, knownCharge } from '../../usage/spend/charge'
import type { ChargeGap } from '../../../shared/usage/charge-gap'
import { OPENAI_BILL_PROVIDER } from '../../../shared/usage/provider-capabilities'
import { scopedRollupUnpriced } from '../../usage/spend/unpriced'
import { m365CreditsSql, m365UnpricedCreditsSql, m365UnpricedMonthSql, withM365Incomplete } from '../../usage/m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface KpiRow extends Record<string, unknown> {
  genuine: string
  tokens: string
  active_users: number
  as_of: string | null
  m365_credits: string | null
  m365_unpriced_credits: string | null
  m365_unpriced_months: string[] | null
  usage_unpriced?: boolean
}
interface ChargeRow extends Record<string, unknown> {
  openai: string | null
  priced: boolean | null
  unpriced: string | null
  anthropic: string
  copilot: string
}

export interface ReportKpiScope {
  usage: UsageScope
  finance: FinanceScope
  monthFloorKey: string | null
}

export interface ReportKpiCore {
  genuineUsd: number
  m365DollarsIncomplete?: string
  // why(invariant): the usage total leaves out usage with no price, on any tool, so no forecast is made from it.
  genuineLowerBound?: true
  // why(invariant): null when OpenAI priced none of it; chargeIncomplete says how the figures holding OpenAI fall short.
  chargeableUsd: number | null
  anthropicChargeableUsd: number
  openaiChargeableUsd?: number | null
  chargeIncomplete?: ChargeGap
  copilotChargeableUsd: number
  tokens: number
  activeUsers: number
  prevChargeableUsd: number | null
  chargeMomDeltaPct: number | null
  billedTeammates: number
  billedTokens: number
  avgChargePerBilledUser: number
  copilotPartialMonthUnavailable: boolean
  prevGenuineUsd: number
  momDeltaPct: number | null
  asOfDate: string | null
  monthFloor: string | null
}

export async function fetchKpiCore(
  tx: Tx,
  scope: ReportKpiScope,
  window: UsageWindow,
  opts: { copilotChargeback: boolean; momMonthRange?: MonthRangeUtc | null; now?: Date },
): Promise<ReportKpiCore> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const credits = m365CreditsSql(sql`tool`, sql`credits`)
  const unpricedMonth = m365UnpricedMonthSql(sql`day`, credits)

  // why(provider): the bill lane accrues intra-month at month grain, so the chargeback MoM is withheld until the viewed month closes.
  const now = opts.now ?? new Date()
  const chargeMomClosed = opts.momMonthRange != null && opts.momMonthRange.month < monthKeyUtc(now)
  const prevMonth = chargeMomClosed
    ? monthRangeUtc(monthKeyUtc(new Date(opts.momMonthRange!.monthStartUtc.getTime() - 1)))
    : null

  // why(perf): the Copilot pool rides the billed statement as a scalar subquery, one statement instead of two.
  const [totalsRows, floorMonth, billedRows, prevChargeRows] = await Promise.all([
    tx.execute<KpiRow>(sql`
      WITH per_person AS (
        SELECT teammate_id,
               SUM(cost_usd)  AS cost,
               SUM(tokens)    AS tokens,
               MAX(day)       AS as_of,
               bool_or(${scopedRollupUnpriced()} > 0) AS unpriced,
               SUM(${credits}) AS m365_credits,
               SUM(${m365UnpricedCreditsSql(sql`day`, credits)}) AS m365_unpriced_credits,
               array_agg(DISTINCT ${unpricedMonth})
                 FILTER (WHERE ${unpricedMonth} IS NOT NULL) AS m365_unpriced_months
        FROM ${rollupFrom(scope.usage, null)}
        WHERE ${scopeSql(scope.usage)}
          AND day >= ${startDate}::date
          AND day <  ${endDate}::date
        GROUP BY teammate_id
      )
      SELECT COALESCE(SUM(cost), 0)::text AS genuine,
             COALESCE(SUM(tokens), 0)::text AS tokens,
             COUNT(*) FILTER (WHERE cost > 0)::int AS active_users,
             to_char(MAX(as_of), 'YYYY-MM-DD') AS as_of,
             COALESCE(bool_or(unpriced), FALSE) AS usage_unpriced,
             SUM(m365_credits)::text AS m365_credits,
             SUM(m365_unpriced_credits)::text AS m365_unpriced_credits,
             (SELECT array_agg(DISTINCT m ORDER BY m) FROM per_person, unnest(m365_unpriced_months) m) AS m365_unpriced_months
      FROM per_person`),
    scope.monthFloorKey === null
      ? null
      : reportMonthFloor(tx, {
          key: scope.monthFloorKey,
          where: scope.usage.kind === 'clamped' ? scope.usage.predicate : null,
        }),
    tx.execute<{ anthropic: string; openai: string | null; has_openai: boolean | null; priced: boolean | null; unpriced: string | null; billed_teammates: number; billed_tokens: string; copilot: string }>(sql`
      SELECT COALESCE(SUM(b.usd) FILTER (WHERE b.provider = 'anthropic'), 0)::text AS anthropic,
             SUM(b.usd) FILTER (WHERE b.provider = ${OPENAI_BILL_PROVIDER})::text AS openai,
             bool_or(b.provider = ${OPENAI_BILL_PROVIDER}) AS has_openai, bool_and(b.priced) AS priced, SUM(b.unpriced)::text AS unpriced,
             COUNT(b.teammate_id) FILTER (WHERE b.provider = 'anthropic')::int AS billed_teammates,
             COALESCE(SUM(b.tokens) FILTER (WHERE b.provider = 'anthropic'), 0)::text AS billed_tokens,
             (SELECT COALESCE(SUM(c.usd), 0)::text
                FROM (${billRowsSql({ basis: 'charged', held: 'pool', chargeable: true, window: { from: startDate, to: endDate, months: true }, scope: { where: scopeSql(scope.finance) }, groupBy: ['product'] })}) c) AS copilot
      FROM (${billRowsSql({ basis: 'charged', held: NOT_POOLED, window: { from: startDate, to: endDate }, scope: { where: scopeSql(scope.finance) }, groupBy: ['person', 'provider'] })}) b`),
    prevMonth
      ? tx.execute<ChargeRow>(sql`
        SELECT COALESCE(SUM(c.usd) FILTER (WHERE c.provider = 'anthropic'), 0)::text AS anthropic,
               COALESCE(SUM(c.usd) FILTER (WHERE c.provider = 'github' AND c.chargeable), 0)::text AS copilot,
               SUM(c.usd) FILTER (WHERE c.provider = ${OPENAI_BILL_PROVIDER})::text AS openai, bool_and(c.priced) AS priced, SUM(c.unpriced)::text AS unpriced
        FROM (${billRowsSql({ basis: 'charged', window: { from: prevMonth.startIso.slice(0, 10), to: prevMonth.endIso.slice(0, 10), months: true }, scope: { where: scopeSql(scope.finance) }, groupBy: ['provider', 'chargeable'] })}) c`)
      : null,
  ])
  const [totals] = [...totalsRows]
  const [billed] = [...billedRows]
  const [prevCharge] = prevChargeRows ? [...prevChargeRows] : []
  const prevChargeableAnthropic = Number(prevCharge?.anthropic ?? 0)
  const prevChargeableCopilot = Number(prevCharge?.copilot ?? 0)

  const anthropicChargeableUsd = Number(billed?.anthropic ?? 0)
  const copilotChargeableUsd = Number(billed?.copilot ?? 0)
  const isMonthAligned = isMonthAlignedWindow(window)
  const foldCopilot = opts.copilotChargeback && isMonthAligned
  const copilotPartialMonthUnavailable = opts.copilotChargeback && !isMonthAligned
  const openai = chargeOf(billed?.openai, billed?.priced, billed?.unpriced)
  const chargeable = addCharges(knownCharge(anthropicChargeableUsd), openai, knownCharge(foldCopilot ? copilotChargeableUsd : 0))
  const prevChargeable = addCharges(
    knownCharge(prevChargeableAnthropic),
    chargeOf(prevCharge?.openai, prevCharge?.priced, prevCharge?.unpriced),
    knownCharge(foldCopilot ? prevChargeableCopilot : 0),
  )
  const chargeableUsd = chargeable.usd
  const prevChargeableUsd = prevChargeable.usd
  // why(invariant): a partly priced month compared with a full one, or the reverse, is no change figure.
  const comparable = chargeable.complete && prevChargeable.complete
  const genuineUsd = Number(totals?.genuine ?? 0)
  const asOfDate = totals?.as_of ?? null
  let prevGenuineUsd = 0
  if (opts.momMonthRange && asOfDate) {
    const momPrevWindow = momPaceWindow(
      opts.momMonthRange,
      new Date(`${asOfDate}T00:00:00.000Z`),
    )
    const [prev] = [
      ...(await tx.execute<{ genuine: string }>(sql`
        SELECT COALESCE(SUM(cost_usd), 0)::text AS genuine
        FROM ${rollupFrom(scope.usage, null)}
        WHERE ${scopeSql(scope.usage)}
          AND day >= ${momPrevWindow.startIso.slice(0, 10)}::date
          AND day <  ${momPrevWindow.endIso.slice(0, 10)}::date`)),
    ]
    prevGenuineUsd = Number(prev?.genuine ?? 0)
  }

  const billedTeammates = Number(billed?.billed_teammates ?? 0)
  const m365Note = withM365Incomplete(totals).dollarsIncomplete
  return {
    genuineUsd,
    ...(m365Note ? { m365DollarsIncomplete: m365Note } : {}),
    ...(totals?.usage_unpriced ? { genuineLowerBound: true as const } : {}),
    anthropicChargeableUsd,
    copilotChargeableUsd,
    ...(billed?.has_openai ? { openaiChargeableUsd: openai.usd } : {}),
    ...incompleteFlag(chargeable),
    chargeableUsd,
    tokens: Number(totals?.tokens ?? 0),
    activeUsers: Number(totals?.active_users ?? 0),
    prevChargeableUsd,
    chargeMomDeltaPct:
      comparable && chargeableUsd !== null && prevChargeableUsd !== null && prevChargeableUsd > 0
        ? (chargeableUsd - prevChargeableUsd) / prevChargeableUsd
        : null,
    billedTeammates,
    billedTokens: Number(billed?.billed_tokens ?? 0),
    avgChargePerBilledUser: billedTeammates > 0 ? anthropicChargeableUsd / billedTeammates : 0,
    copilotPartialMonthUnavailable,
    prevGenuineUsd,
    momDeltaPct: prevGenuineUsd > 0 ? (genuineUsd - prevGenuineUsd) / prevGenuineUsd : null,
    asOfDate,
    monthFloor: floorMonth,
  }
}
