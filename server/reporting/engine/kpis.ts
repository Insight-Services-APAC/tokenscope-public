import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { laneListSql } from '../../../shared/usage/vendor'
import {
  GITHUB_CHARGEABLE_LANES,
  GITHUB_FIREWALL_EXCLUSIONS,
} from '../../../shared/usage/github-surface'
import { isMonthAlignedWindow, momPaceWindow, type UsageWindow } from '../params'
import { monthKeyUtc, monthRangeUtc, type MonthRangeUtc } from '../../utils/period'
import { reportMonthFloor } from '../month-floor'
import { scopeSql, type FinanceScope, type UsageScope, rollupFrom } from './scope'
import { m365UnpricedCreditsSql, m365UnpricedMonthSql, withM365Incomplete } from '../../usage/m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface KpiRow extends Record<string, unknown> {
  genuine: string
  tokens: string
  active_users: number
  as_of: string | null
  m365_credits: string | null
  m365_unpriced_credits: string | null
  m365_unpriced_months: string[] | null
}
interface ChargeRow extends Record<string, unknown> {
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
  chargeableUsd: number
  anthropicChargeableUsd: number
  copilotChargeableUsd: number
  tokens: number
  activeUsers: number
  prevChargeableUsd: number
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
               SUM(credits)   AS m365_credits,
               SUM(${m365UnpricedCreditsSql(sql`day`, sql`credits`)}) AS m365_unpriced_credits,
               array_agg(DISTINCT ${m365UnpricedMonthSql(sql`day`, sql`credits`)})
                 FILTER (WHERE ${m365UnpricedMonthSql(sql`day`, sql`credits`)} IS NOT NULL) AS m365_unpriced_months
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
    tx.execute<{ anthropic: string; billed_teammates: number; billed_tokens: string; copilot: string }>(sql`
      SELECT COALESCE(SUM(bill_usd), 0)::text AS anthropic,
             COUNT(DISTINCT teammate_id)::int AS billed_teammates,
             COALESCE(SUM(bill_tokens), 0)::text AS billed_tokens,
             (SELECT COALESCE(SUM(charge_usd), 0)::text
                FROM v_finance_chargeback_month
               WHERE ${scopeSql(scope.finance)}
                 AND tool IN (${laneListSql(GITHUB_CHARGEABLE_LANES)})
                 AND period_month >= ${startDate}::date AND period_month < ${endDate}::date) AS copilot
      FROM v_finance_bill_chargeback
      WHERE ${scopeSql(scope.finance)}
        AND period_date >= ${startDate}::date AND period_date < ${endDate}::date`),
    prevMonth
      ? tx.execute<ChargeRow>(sql`
        SELECT COALESCE(SUM(charge_usd) FILTER (WHERE tool NOT IN (${laneListSql(GITHUB_FIREWALL_EXCLUSIONS)}) OR tool IS NULL), 0)::text AS anthropic,
               COALESCE(SUM(charge_usd) FILTER (WHERE tool IN (${laneListSql(GITHUB_CHARGEABLE_LANES)})), 0)::text  AS copilot
        FROM v_finance_chargeback_month
        WHERE ${scopeSql(scope.finance)}
          AND period_month >= ${prevMonth.startIso.slice(0, 10)}::date AND period_month < ${prevMonth.endIso.slice(0, 10)}::date`)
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
  const chargeableUsd = anthropicChargeableUsd + (foldCopilot ? copilotChargeableUsd : 0)
  const prevChargeableUsd = prevChargeableAnthropic + (foldCopilot ? prevChargeableCopilot : 0)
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
    anthropicChargeableUsd,
    copilotChargeableUsd,
    chargeableUsd,
    tokens: Number(totals?.tokens ?? 0),
    activeUsers: Number(totals?.active_users ?? 0),
    prevChargeableUsd,
    chargeMomDeltaPct:
      prevChargeableUsd > 0 ? (chargeableUsd - prevChargeableUsd) / prevChargeableUsd : null,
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
