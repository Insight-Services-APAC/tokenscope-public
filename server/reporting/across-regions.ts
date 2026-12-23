import { CODEX_TOOL } from '../../shared/usage/openai-surface'
import { sql } from 'drizzle-orm'
import { wholeCompanyFinance, wholeCompanyUsage } from './engine/scope'
import { fetchKpiCore, type ReportKpiCore } from './engine/kpis'
import { fetchPerPerson, type PerPersonKpi } from './engine/per-person'
import { fetchDrivers, type DriversResult } from './engine/drivers'
import { fetchConcentrationSql } from './engine/concentration-sql'
import type { PeoplePageRequest } from './engine/people-page'
import type { ServerClock } from '../../shared/reports/clock'
import { fetchUsageWeeklyLanes, fetchDailyMetrics } from './engine/usage-series'
import { fetchUsageBudgetCoverage } from './engine/usage-coverage'
import { codexSourceOf, fetchTierExposure } from './engine/tier-exposure'
import {
  fetchChargebackTrend,
  fetchChargebackLaneTrend,
  fetchChargebackLanes,
} from './engine/chargeback-series'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { driverCsvLabel } from '../../shared/reports/vocabulary'
import { SPLIT_AXES } from '../../shared/reports/split-axes'
import { laneListSql, SECTION_A_USAGE_TOOLS } from '../../shared/usage/vendor'
import { CLAUDE_CODE_TOOL } from '../../shared/usage/surface'
import type { SpendLens } from '../../shared/usage/lens'
import {
  COPILOT_CLI_TOOL,
  COPILOT_AGENT_TOOL,
} from '../../shared/usage/github-surface'
import { m365Aggregates, m365CreditsSql, withM365Incomplete, rollupLive, unitDailyLive } from '../usage/m365-lane'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import {
  buildSeasonality,
  fillDowBuckets,
  driverProvenanceCsvCells,
  driverSurfaceMixCsvCell,
  driverProjectCsvCells,
  DRIVER_PROJECT_CSV_COLUMNS,
  driverArmCsvLines,
  type UsageWindow,
} from './params'
import type { MonthRangeUtc } from '../utils/period'
import type {
  MeasureLane,
  BilledLaneMeta,
  ChargebackCoverage,
  DriverRow,
  DailyMetric,
  ProviderSplit,
  AcrossTrendPoint,
  ActiveTrendPoint,
  SeasonalityCell,
  ChargeDailyPoint,
  ChargeLanePoint,
  ChargebackLaneRow,
  ChargeDowBucket,
  UsageSurfaceWeeklyCell,
  UsageBudgetCoverage,
} from '../../shared/reports/types'
import type { TierExposure } from '../../shared/reports/tier-exposure'
import type { ConcentrationStats } from '../../shared/reports/concentration'
import { billRowsSql, NOT_POOLED } from '../usage/spend/billed'
import { addCharges, chargeOf, incompleteFlag, knownCharge, type Charge } from '../usage/spend/charge'
import type { ChargeGap } from '../../shared/usage/charge-gap'
import { OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'

type Tx = PostgresJsDatabase<Record<string, unknown>>


export type { UsageWindow }

export const ACROSS_DRIVER_AXES = [
  'practice',
  'teammate',
  'model',
  'project',
  'surface',
  ...SPLIT_AXES,
] as const
export type AcrossDriverAxis = (typeof ACROSS_DRIVER_AXES)[number]

export interface AcrossKpis extends ReportKpiCore {
  avgPerUserUsd: number
}

export async function fetchAcrossKpis(
  tx: Tx,
  window: UsageWindow,
  opts: { copilotChargeback: boolean; momMonthRange?: MonthRangeUtc | null; now?: Date },
): Promise<AcrossKpis> {
  const core = await fetchKpiCore(
    tx,
    {
      usage: wholeCompanyUsage,
      finance: wholeCompanyFinance,
      monthFloorKey: 'across:global',
    },
    window,
    opts,
  )

  return {
    ...core,
    avgPerUserUsd: core.activeUsers > 0 ? core.genuineUsd / core.activeUsers : 0,
  }
}

export async function fetchAcrossDailyMetrics(
  tx: Tx,
  window: UsageWindow,
  clock: ServerClock,
): Promise<DailyMetric[]> {
  return fetchDailyMetrics(tx, wholeCompanyUsage, window, clock)
}

export async function fetchAcrossUsageBudgetCoverage(
  tx: Tx,
  window: UsageWindow,
): Promise<UsageBudgetCoverage> {
  return fetchUsageBudgetCoverage(tx, wholeCompanyUsage, window, 'the whole company')
}

export async function fetchAcrossTierExposure(
  tx: Tx,
  window: UsageWindow,
): Promise<TierExposure> {
  return fetchTierExposure(tx, wholeCompanyFinance, window, codexSourceOf(wholeCompanyUsage))
}

export async function fetchAcrossChargebackTrend(
  tx: Tx,
  window: UsageWindow,
  clock: ServerClock,
): Promise<ChargeDailyPoint[]> {
  return fetchChargebackTrend(tx, wholeCompanyFinance, window, clock)
}


export async function fetchAcrossChargebackLaneTrend(
  tx: Tx,
  window: UsageWindow,
): Promise<ChargeLanePoint[]> {
  return fetchChargebackLaneTrend(tx, wholeCompanyFinance, window)
}

export async function fetchAcrossUsageWeeklyLanes(
  tx: Tx,
  window: UsageWindow,
): Promise<UsageSurfaceWeeklyCell[]> {
  return fetchUsageWeeklyLanes(tx, wholeCompanyUsage, window)
}

export async function fetchAcrossChargebackLanes(
  tx: Tx,
  window: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<ChargebackLaneRow[]> {
  return fetchChargebackLanes(tx, wholeCompanyFinance, window, opts)
}

export async function fetchAcrossChargebackDow(
  tx: Tx,
  window: UsageWindow,
): Promise<ChargeDowBucket[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const rows = await tx.execute<{ dow: number; charge: string | null; priced: boolean; unpriced: string }>(sql`
    SELECT (EXTRACT(ISODOW FROM b.day)::int - 1) AS dow,
           SUM(b.usd)::text AS charge, bool_and(b.priced) AS priced, SUM(b.unpriced)::text AS unpriced
    FROM (${billRowsSql({ basis: 'charged', held: NOT_POOLED, window: { from: startDate, to: endDate }, groupBy: ['day'] })}) b
    GROUP BY 1`)
  return fillDowBuckets(new Map([...rows].map((r) => [Number(r.dow), chargeOf(r.charge, r.priced, r.unpriced)])))
}

export interface AcrossRegionCard {
  regionId: string | null
  code: string | null
  displayName: string
  genuineUsd: number
  anthropicChargeableUsd: number
  openaiChargeableUsd?: number | null
  copilotChargeableUsd: number
  chargeableUsd: number | null
  chargeIncomplete?: ChargeGap
  activeUsers: number
  avgPerUserUsd: number
  sharePct: number
}

export async function fetchAcrossRegionCards(
  tx: Tx,
  window: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<AcrossRegionCard[]> {
  const usageRows = await tx.execute<{
    region_id: string | null
    code: string | null
    display_name: string | null
    genuine: string
    active_users: number
  }>(sql`
    SELECT u.region_id::text AS region_id, r.code, r.display_name,
           COALESCE(SUM(u.cost_usd), 0)::text AS genuine,
           COUNT(DISTINCT u.teammate_id)::int AS active_users
    FROM v_usage_rollup_current u
    LEFT JOIN region r ON r.id = u.region_id
    WHERE u.day >= ${window.startIso.slice(0, 10)}::date
      AND u.day <  ${window.endIso.slice(0, 10)}::date
    GROUP BY u.region_id, r.code, r.display_name
    ORDER BY SUM(u.cost_usd) DESC NULLS LAST`)

  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const chargeRows = await tx.execute<{
    region_id: string | null
    anthropic: string
    copilot: string
    openai: string | null
    has_openai: boolean
    priced: boolean
    unpriced: string
  }>(sql`
    SELECT c.region_id::text AS region_id,
           COALESCE(SUM(c.usd) FILTER (WHERE c.provider = 'anthropic'), 0)::text AS anthropic,
           COALESCE(SUM(c.usd) FILTER (WHERE c.provider = 'github' AND c.chargeable), 0)::text AS copilot,
           SUM(c.usd) FILTER (WHERE c.provider = ${OPENAI_BILL_PROVIDER})::text AS openai,
           bool_or(c.provider = ${OPENAI_BILL_PROVIDER}) AS has_openai, bool_and(c.priced) AS priced, SUM(c.unpriced)::text AS unpriced
    FROM (${billRowsSql({ basis: 'charged', window: { from: startDate, to: endDate, months: true }, groupBy: ['region', 'provider', 'chargeable'] })}) c
    GROUP BY c.region_id`)

  const chargeByRegion = new Map<string | null, { anthropic: number; copilot: number; openai?: Charge }>()
  for (const c of chargeRows) {
    chargeByRegion.set(c.region_id ?? null, {
      anthropic: Number(c.anthropic),
      copilot: Number(c.copilot),
      ...(c.has_openai ? { openai: chargeOf(c.openai, c.priced, c.unpriced) } : {}),
    })
  }

  const rows = [...usageRows]
  // why(invariant): OpenAI's unmatched remainder has no region, so a company with no unassigned usage still gets the card that holds it.
  const noRegion = chargeByRegion.get(null)?.openai
  if (noRegion && noRegion.usd !== 0 && !rows.some((r) => r.region_id === null)) {
    rows.push({ region_id: null, code: null, display_name: null, genuine: '0', active_users: 0 })
  }
  const totalGenuine = rows.reduce((a, r) => a + Number(r.genuine), 0)
  return rows.map((r) => {
    const genuineUsd = Number(r.genuine)
    const activeUsers = Number(r.active_users)
    const charge = chargeByRegion.get(r.region_id ?? null) ?? { anthropic: 0, copilot: 0 }
    const chargeable = addCharges(knownCharge(charge.anthropic), charge.openai, knownCharge(opts.copilotChargeback ? charge.copilot : 0))
    return {
      regionId: r.region_id,
      code: r.code,
      displayName: r.display_name ?? 'Unassigned',
      genuineUsd,
      anthropicChargeableUsd: charge.anthropic,
      copilotChargeableUsd: charge.copilot,
      ...(charge.openai === undefined ? {} : { openaiChargeableUsd: charge.openai.usd }),
      chargeableUsd: chargeable.usd,
      ...incompleteFlag(chargeable),
      activeUsers,
      avgPerUserUsd: activeUsers > 0 ? genuineUsd / activeUsers : 0,
      sharePct: totalGenuine > 0 ? genuineUsd / totalGenuine : 0,
    }
  })
}

export interface AcrossChargebackRegionRow {
  regionId: string | null
  label: string
  chargeableUsd: number | null
  chargeIncomplete?: ChargeGap
}

export async function fetchAcrossChargebackByRegion(
  tx: Tx,
  window: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<AcrossChargebackRegionRow[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  // why(provider): the per-person lines are all chargeable and the pooled ones join only once Copilot chargeback is validated.
  const lines = opts.copilotChargeback ? { chargeable: true } : { held: NOT_POOLED }
  const rows = await tx.execute<{
    region_id: string | null
    label: string | null
    value: string | null
    priced: boolean
    unpriced: string
  }>(sql`
    WITH charges AS (
      SELECT region_id, usd AS value, priced, unpriced
      FROM (${billRowsSql({ basis: 'charged', ...lines, window: { from: startDate, to: endDate }, groupBy: ['region'] })}) b
    )
    SELECT c.region_id::text AS region_id, r.display_name AS label,
           SUM(c.value)::text AS value, bool_and(c.priced) AS priced, SUM(c.unpriced)::text AS unpriced
    FROM charges c LEFT JOIN region r ON r.id = c.region_id
    GROUP BY c.region_id, r.display_name
    ORDER BY SUM(c.value) DESC NULLS LAST`)
  return [...rows].map((r) => {
    const c = chargeOf(r.value, r.priced, r.unpriced)
    return {
      regionId: r.region_id,
      label: r.label ?? (r.region_id ? 'Unknown region' : 'Unassigned'),
      chargeableUsd: c.usd,
      ...incompleteFlag(c),
    }
  })
}

export async function fetchProviderSplit(tx: Tx, window: UsageWindow): Promise<ProviderSplit> {
  const [row] = [
    ...(await tx.execute<{
      cc_spend: string
      cc_users: number
      cp_spend: string
      cp_users: number
      ca_spend: string
      ca_users: number
      ms_spend: string
      ms_users: number
      codex_spend: string
      codex_users: number
      ot_spend: string
      m365_credits: string | null
      m365_unpriced_credits: string | null
      m365_unpriced_months: string[] | null
      ot_users: number
    }>(sql`
      SELECT
        COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${CLAUDE_CODE_TOOL}), 0)::text AS cc_spend,
        COUNT(DISTINCT teammate_id) FILTER (WHERE tool = ${CLAUDE_CODE_TOOL})::int AS cc_users,
        COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${COPILOT_CLI_TOOL}), 0)::text AS cp_spend,
        COUNT(DISTINCT teammate_id) FILTER (WHERE tool = ${COPILOT_CLI_TOOL})::int AS cp_users,
        COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${COPILOT_AGENT_TOOL}), 0)::text AS ca_spend,
        COUNT(DISTINCT teammate_id) FILTER (WHERE tool = ${COPILOT_AGENT_TOOL})::int AS ca_users,
        COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${M365_COPILOT_TOOL}), 0)::text AS ms_spend,
        COUNT(DISTINCT teammate_id) FILTER (WHERE tool = ${M365_COPILOT_TOOL})::int AS ms_users,
        ${m365Aggregates(sql`day`, m365CreditsSql(sql`tool`, sql`credits`))},
        COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${CODEX_TOOL}), 0)::text AS codex_spend,
        COUNT(DISTINCT teammate_id) FILTER (WHERE tool = ${CODEX_TOOL})::int AS codex_users,
        COALESCE(SUM(cost_usd) FILTER (WHERE tool NOT IN (${laneListSql(SECTION_A_USAGE_TOOLS)}) OR tool IS NULL), 0)::text AS ot_spend,
        COUNT(DISTINCT teammate_id) FILTER (WHERE tool NOT IN (${laneListSql(SECTION_A_USAGE_TOOLS)}) OR tool IS NULL)::int AS ot_users
      FROM ${rollupLive} AS usage_rollup_daily
      WHERE day >= ${window.startIso.slice(0, 10)}::date
        AND day <  ${window.endIso.slice(0, 10)}::date`)),
  ]
  return {
    claudeCode: { spendUsd: Number(row?.cc_spend ?? 0), activeUsers: Number(row?.cc_users ?? 0) },
    copilotCli: { spendUsd: Number(row?.cp_spend ?? 0), activeUsers: Number(row?.cp_users ?? 0) },
    ...(Number(row?.codex_users ?? 0) > 0
      ? { codex: { spendUsd: Number(row?.codex_spend ?? 0), activeUsers: Number(row?.codex_users ?? 0) } }
      : {}),
    copilotAgent: { spendUsd: Number(row?.ca_spend ?? 0), activeUsers: Number(row?.ca_users ?? 0) },
    ...(Number(row?.ms_users ?? 0) > 0
      ? {
          microsoft: {
            spendUsd: Number(row?.ms_spend ?? 0),
            activeUsers: Number(row?.ms_users ?? 0),
            ...withM365Incomplete(row),
          },
        }
      : {}),
    other: { spendUsd: Number(row?.ot_spend ?? 0), activeUsers: Number(row?.ot_users ?? 0) },
  }
}

export async function fetchAcrossTrend(tx: Tx, window: UsageWindow): Promise<AcrossTrendPoint[]> {
  const rows = await tx.execute<{
    day: string
    claude: string
    copilot: string
    agent: string
    m365: string
    codex: string
    other: string
  }>(sql`
    SELECT to_char(day, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${CLAUDE_CODE_TOOL}), 0)::text AS claude,
           COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${COPILOT_CLI_TOOL}), 0)::text AS copilot,
           COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${COPILOT_AGENT_TOOL}), 0)::text AS agent,
           COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${M365_COPILOT_TOOL}), 0)::text AS m365,
           COALESCE(SUM(cost_usd) FILTER (WHERE tool = ${CODEX_TOOL}), 0)::text AS codex,
           COALESCE(SUM(cost_usd) FILTER (WHERE tool NOT IN (${laneListSql(SECTION_A_USAGE_TOOLS)}) OR tool IS NULL), 0)::text AS other
    FROM ${rollupLive} AS usage_rollup_daily
    WHERE day >= ${window.startIso.slice(0, 10)}::date
      AND day <  ${window.endIso.slice(0, 10)}::date
    GROUP BY 1 ORDER BY 1`)
  const series: AcrossTrendPoint[] = []
  for (const r of rows) {
    if (Number(r.claude) > 0) series.push({ day: r.day, key: 'claude-code', value: Number(r.claude) })
    if (Number(r.copilot) > 0) series.push({ day: r.day, key: 'copilot-cli', value: Number(r.copilot) })
    if (Number(r.agent) > 0) series.push({ day: r.day, key: 'copilot-agent', value: Number(r.agent) })
    if (Number(r.m365) > 0) series.push({ day: r.day, key: 'm365-copilot', value: Number(r.m365) })
    if (Number(r.codex) > 0) series.push({ day: r.day, key: CODEX_TOOL, value: Number(r.codex) })
    if (Number(r.other) > 0) series.push({ day: r.day, key: 'other', value: Number(r.other) })
  }
  return series
}

export async function fetchAcrossDrivers(
  tx: Tx,
  range: UsageWindow,
  axis: AcrossDriverAxis,
  lens: SpendLens = 'usage',
  opts: { copilotChargeback?: boolean; people?: PeoplePageRequest } = {},
): Promise<DriversResult> {
  return fetchDrivers(tx, wholeCompanyUsage, range, axis, lens, {
    people: opts.people,
    financeScope: wholeCompanyFinance,
    copilotChargeback: opts.copilotChargeback ?? false,
    offeredAxes: ACROSS_DRIVER_AXES,
  })
}

export {
  computeConcentration,
  type ConcentrationSegmentKey,
  type ConcentrationSegmentStat,
  type ConcentrationCohortStat,
  type ConcentrationStats,
} from '../../shared/reports/concentration'

export async function fetchConcentration(
  tx: Tx,
  range: UsageWindow,
): Promise<ConcentrationStats> {
  return fetchConcentrationSql(
    tx,
    sql`SELECT COALESCE(SUM(cost_usd), 0) AS cost
        FROM ${rollupLive} AS usage_rollup_daily
        WHERE day >= ${range.startIso.slice(0, 10)}::date
          AND day <  ${range.endIso.slice(0, 10)}::date
        GROUP BY teammate_id`,
  )
}

export type AcrossPerPerson = PerPersonKpi

export async function fetchAcrossPerPerson(
  tx: Tx,
  window: UsageWindow,
  opts: { momMonthRange?: MonthRangeUtc | null; asOfDate?: string | null } = {},
): Promise<AcrossPerPerson> {
  return fetchPerPerson(tx, wholeCompanyUsage, window, opts)
}

export async function fetchAcrossSeasonality(
  tx: Tx,
  window: UsageWindow,
): Promise<{ weeks: string[]; cells: SeasonalityCell[] }> {
  const rows = await tx.execute<{ iso_week: string; dow: number; value: string }>(sql`
    SELECT to_char(day, 'IYYY-"W"IW') AS iso_week,
           (EXTRACT(ISODOW FROM day)::int - 1) AS dow,
           COALESCE(SUM(cost_usd), 0)::text AS value
    FROM ${unitDailyLive} AS usage_unit_daily
    WHERE day >= ${window.startIso.slice(0, 10)}::date
      AND day <  ${window.endIso.slice(0, 10)}::date
    GROUP BY 1, 2
    ORDER BY 1, 2`)
  return buildSeasonality([...rows])
}

export async function fetchAcrossActiveTrend(
  tx: Tx,
  window: UsageWindow,
): Promise<ActiveTrendPoint[]> {
  const rows = await tx.execute<{ day: string; claude: number; copilot: number; codex: number }>(sql`
    SELECT to_char(day, 'YYYY-MM-DD') AS day,
           COUNT(DISTINCT teammate_id) FILTER (WHERE tool = 'claude-code')::int AS claude,
           COUNT(DISTINCT teammate_id) FILTER (WHERE tool = 'copilot-cli')::int AS copilot,
           COUNT(DISTINCT teammate_id) FILTER (WHERE tool = ${CODEX_TOOL})::int AS codex
    FROM ${rollupLive} AS usage_rollup_daily
    WHERE day >= ${window.startIso.slice(0, 10)}::date
      AND day <  ${window.endIso.slice(0, 10)}::date
    GROUP BY 1 ORDER BY 1`)
  return [...rows].map((r) => ({
    day: r.day,
    claudeCode: Number(r.claude),
    copilot: Number(r.copilot),
    ...(Number(r.codex) > 0 ? { codex: Number(r.codex) } : {}),
  }))
}

function usd(n: number): string {
  return n.toFixed(2)
}

export function acrossDriversToCsv(
  rows: DriverRow[],
  meta: {
    month: string
    asOfDate: string | null
    axis: string
    lane: MeasureLane
    billedLane?: BilledLaneMeta
    chargebackCoverage?: ChargebackCoverage
  },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope across-regions drivers · axis=${meta.axis} · lane=${meta.lane} · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'} · scope=whole-company`
    ),
    `driver,spend_usd,share_pct,spend_class,otel_emitted_usd,api_reconciled_usd,provider_usage_usd,surface_mix,${DRIVER_PROJECT_CSV_COLUMNS}`,
    ...rows.map(
      (r) =>
        `${csvEscape(driverCsvLabel(r))},${usd(r.usd)},${(r.sharePct * 100).toFixed(1)},${csvEscape(r.spendClass)},` +
        `${driverProvenanceCsvCells(r).join(',')},${csvEscape(driverSurfaceMixCsvCell(r))},${driverProjectCsvCells(r)}`,
    ),
    ...driverArmCsvLines(meta.billedLane, meta.chargebackCoverage),
  ]
  return lines.join('\n') + '\n'
}

export function acrossRegionsToCsv(
  cards: AcrossRegionCard[],
  meta: { month: string; asOfDate: string | null },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope across-regions region-comparison · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'} · scope=whole-company`
    ),
    'region,genuine_usd,active_users,avg_per_user_usd,share_pct',
    ...cards.map(
      (c) =>
        `${csvEscape(c.displayName)},${usd(c.genuineUsd)},${c.activeUsers},${usd(c.avgPerUserUsd)},${(c.sharePct * 100).toFixed(1)}`,
    ),
  ]
  return lines.join('\n') + '\n'
}

export function concentrationToCsv(
  stats: ConcentrationStats,
  meta: { month: string; asOfDate: string | null },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope across-regions concentration · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'} · scope=whole-company · active_users=${stats.activeUsers}`
    ),
    'cohort,share_pct',
    `Top 1%,${(stats.top1 * 100).toFixed(1)}`,
    `Top 5%,${(stats.top5 * 100).toFixed(1)}`,
    `Top 10%,${(stats.top10 * 100).toFixed(1)}`,
    '',
    'segment,users,spend_usd,share_pct,avg_usd,median_usd',
    ...stats.segments.map(
      (s) =>
        `${csvEscape(s.label)},${s.count},${usd(s.totalUsd)},${(s.sharePct * 100).toFixed(1)},${usd(s.avgUsd)},${usd(s.medianUsd)}`,
    ),
  ]
  return lines.join('\n') + '\n'
}
