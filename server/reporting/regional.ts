import { CODEX_LABEL, CODEX_TOOL } from '../../shared/usage/openai-surface'
import { sql, type SQL } from 'drizzle-orm'
import { clampedFinance, clampedUsage, currentPlacementTeammates } from './engine/scope'
import type { PeoplePageRequest } from './engine/people-page'
import { vendorSplitAggregates } from './vendor-split'
import { fetchKpiCore, type ReportKpiCore } from './engine/kpis'
import { rollupUnpriced } from '../usage/spend/unpriced'
import { fetchPerPerson, type PerPersonKpi } from './engine/per-person'
import { fetchDrivers, type DriversResult } from './engine/drivers'
import type { ServerClock } from '../../shared/reports/clock'
import { fetchUsageWeeklyLanes, fetchDailyMetrics } from './engine/usage-series'
import { fetchUsageBudgetCoverage } from './engine/usage-coverage'
import { fetchSpendTrend, fetchActiveTrend, type TrendPoint } from './engine/trend-series'
import { codexSourceOf, fetchTierExposure } from './engine/tier-exposure'
import {
  fetchChargebackTrend,
  fetchChargebackLaneTrend,
  fetchChargebackLanes,
} from './engine/chargeback-series'
import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  callerHomeUnitQuery,
  managerScopePredicate,
  orgSubtreeScopePredicate,
} from '../auth/org-subtree-scope'
import { orgSubtreeIds } from '../auth/org-subtree'
import { TEAMMATE_DRILL_FACTS, teammateDrillFacts } from './teammate-drill-facts'
import { isOrgWideRole } from '../../shared/auth/roles'
import { startsOnOwnRegion } from '../../shared/auth/report-visibility'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { driverCsvLabel } from '../../shared/reports/vocabulary'
import { SPLIT_AXES } from '../../shared/reports/split-axes'
import { laneListSql, SECTION_A_USAGE_TOOLS } from '../../shared/usage/vendor'
import { CLAUDE_CODE_TOOL } from '../../shared/usage/surface'
import type { SpendLens } from '../../shared/usage/lens'
import { UNALLOCATED_KEY, UNALLOCATED_LABEL } from '../../shared/reports/unallocated'
import { UNASSIGNED_REGION_CODE } from '../../shared/placement/holding-nodes'
import {
  COPILOT_CLI_TOOL,
  COPILOT_AGENT_TOOL,
} from '../../shared/usage/github-surface'
import { m365Aggregates, withM365Incomplete } from '../usage/m365-lane'
import { M365_COPILOT_TOOL, MICROSOFT_LANE_LABEL } from '../../shared/usage/microsoft-surface'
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
  SpendClass,
  ProviderSplit,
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
import { billRowsSql, NOT_POOLED } from '../usage/spend/billed'
import { chargeOf, incompleteFlag } from '../usage/spend/charge'
import type { ChargeGap } from '../../shared/usage/charge-gap'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface RegionalCaller {
  role: string
  regionId: string
}

export interface RegionRef {
  id: string
  code: string
  displayName: string
}

export interface OuRef {
  id: string
  path: string
  regionId: string
  code: string
  displayName: string
}

export const REGIONAL_DRIVER_AXES = ['practice', 'teammate', 'model', 'project', 'surface', ...SPLIT_AXES] as const
export type RegionalDriverAxis = (typeof REGIONAL_DRIVER_AXES)[number]

export interface RegionalScope {
  effectiveRegionId: string
  region: RegionRef | null
  regionOptions: RegionRef[]
  isCrossRegion: boolean
  ou: OuRef | null
  usageScope: (teammateCol: string) => SQL
  financeScope: (regionCol: string, costOwningCol: string) => SQL
  scopeKey: string
  scopeLabel: string | null
}

export async function fetchRegionOptions(tx: Tx): Promise<RegionRef[]> {
  const rows = await tx.execute<{ id: string; code: string; display_name: string }>(sql`
    SELECT id::text AS id, code, display_name FROM region
    WHERE code <> ${UNASSIGNED_REGION_CODE} ORDER BY display_name, code`)
  return [...rows].map((r) => ({ id: r.id, code: r.code, displayName: r.display_name }))
}

function forbid(detail: string): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail,
    },
  })
}

export async function resolveRegionalScope(
  tx: Tx,
  caller: RegionalCaller,
  params: { region?: string | null; ou?: string | null },
  opts?: { crossRegion?: boolean },
): Promise<RegionalScope> {
  const isCrossRegion = opts?.crossRegion === true
  const isAdmin = caller.role === 'admin'
  const isSubtree = caller.role === 'developer' || caller.role === 'manager'
  // why(rbac): an org-wide role without a cross-region grant is bound to its own region, as admin is.
  const isOrgWide = isOrgWideRole(caller.role)
  if (!isCrossRegion && !isAdmin && !isSubtree && !isOrgWide) {
    forbid(`Role '${caller.role}' is not permitted for the Regional report.`)
  }

  // why(security): the GUC arm is always TRUE for global-finops, so an ungranted org-wide caller gets an explicit own-region clamp on ?ou=.
  const scopeClause = isCrossRegion
    ? sql`TRUE`
    : isOrgWide
      ? sql`org_unit.region_id = ${caller.regionId}::uuid`
      : orgSubtreeScopePredicate('org_unit')
  const ownerClause = sql`EXISTS (
      SELECT 1 FROM cou_owner co
      WHERE co.org_unit_id = org_unit.id AND org_unit.is_cost_owning_unit
        AND co.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
        AND co.revoked_at IS NULL)`
  const usesSubtreeClamp = !isCrossRegion && isSubtree

  // why(perf): the wave carries only reads whose inputs are fixed before any query runs; the region-row read depends on its results and stays sequential.
  const [regionOptionRows, ouRows, gucRows, homeRows] = await Promise.all([
    isCrossRegion ? fetchRegionOptions(tx) : null,
    params.ou
      ? tx.execute<{
          id: string
          path: string
          region_id: string
          code: string
          display_name: string
        }>(sql`
      SELECT id::text AS id, path::text AS path, region_id::text AS region_id, code, display_name
      FROM org_unit
      WHERE id = ${params.ou}::uuid AND retired_at IS NULL
        AND ( ${scopeClause} OR ${ownerClause} )
      LIMIT 1`)
      : null,
    tx.execute<{ org_path: string | null; region: string | null; role: string | null }>(
      sql`SELECT current_setting('app.user_org_path', true) AS org_path,
               current_setting('app.user_region_id', true) AS region,
               current_setting('app.user_role', true) AS role`,
    ),
    usesSubtreeClamp && !params.ou
      ? tx.execute<{ display_name: string }>(callerHomeUnitQuery())
      : null,
  ])
  const regionOptions: RegionRef[] = regionOptionRows ?? []

  let ou: OuRef | null = null
  if (params.ou) {
    const r = ouRows ? [...ouRows][0] : undefined
    if (!r) forbid('org unit not in your scope')
    ou = {
      id: r!.id,
      path: r!.path,
      regionId: r!.region_id,
      code: r!.code,
      displayName: r!.display_name,
    }
  }

  let effectiveRegionId: string
  if (ou) {
    effectiveRegionId = ou.regionId
  } else if (isCrossRegion) {
    if (params.region && !regionOptions.some((o) => o.id === params.region)) {
      throw createError({ statusCode: 404, statusMessage: 'region not found' })
    }
    const ownRegionId = startsOnOwnRegion(caller.role)
      ? regionOptions.find((o) => o.id === caller.regionId)?.id
      : undefined
    effectiveRegionId =
      (params.region && regionOptions.find((o) => o.id === params.region)?.id) ??
      ownRegionId ??
      regionOptions[0]?.id ??
      caller.regionId
  } else {
    effectiveRegionId = caller.regionId
  }

  const rg = await tx.execute<{ id: string; code: string; display_name: string }>(sql`
    SELECT id::text AS id, code, display_name FROM region WHERE id = ${effectiveRegionId}::uuid LIMIT 1`)
  const rgRow = [...rg][0]
  const region: RegionRef | null = rgRow
    ? { id: rgRow.id, code: rgRow.code, displayName: rgRow.display_name }
    : null

  const scopeRole = isCrossRegion ? 'global-finops' : isSubtree ? 'manager' : caller.role
  const scopeCaller = { role: scopeRole, regionId: caller.regionId }
  const usageScope = (teammateCol: string): SQL =>
    currentPlacementTeammates(teammateCol, (regionCol, subtreeCol) =>
      ou
        ? sql`${sql.raw(subtreeCol)} IN (${orgSubtreeIds(ou.path, ou.regionId)})`
        : managerScopePredicate(scopeCaller, effectiveRegionId, regionCol, subtreeCol),
    )
  const financeScope = (regionCol: string, costOwningCol: string): SQL =>
    ou
      ? sql`${sql.raw(costOwningCol)} IN (${orgSubtreeIds(ou.path, ou.regionId, { costOwningOnly: true })})`
      : managerScopePredicate(scopeCaller, effectiveRegionId, regionCol, costOwningCol)

  // why(rls): scopeKey is read back from the session GUCs the predicate reads, so the two cannot drift.
  const g = [...gucRows][0]
  const gucKey = `${g?.org_path ?? '-'}|${g?.region ?? '-'}|${g?.role ?? '-'}`

  let scopeLabel: string | null
  if (ou) {
    scopeLabel = ou.displayName
  } else if (usesSubtreeClamp) {
    scopeLabel = [...(homeRows ?? [])][0]?.display_name ?? null
  } else {
    scopeLabel = region?.displayName ?? 'this region'
  }

  return {
    effectiveRegionId,
    region,
    regionOptions,
    isCrossRegion,
    ou,
    usageScope,
    financeScope,
    scopeKey: `regional:${scopeRole}:${caller.regionId ?? '-'}:${effectiveRegionId}:${ou?.id ?? '-'}:${ou?.path ?? '-'}:${gucKey}`,
    scopeLabel,
  }
}

export type RegionalKpis = ReportKpiCore

export async function fetchRegionalKpis(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
  opts: { copilotChargeback: boolean; momMonthRange?: MonthRangeUtc | null; now?: Date },
): Promise<RegionalKpis> {
  return fetchKpiCore(
    tx,
    {
      usage: clampedUsage(scope.usageScope('teammate_id')),
      finance: clampedFinance(scope.financeScope('region_id', 'cost_owning_unit_id')),
      monthFloorKey: scope.scopeKey,
    },
    range,
    opts,
  )
}

export async function fetchRegionalPerPerson(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
  opts: { momMonthRange?: MonthRangeUtc | null; asOfDate?: string | null } = {},
): Promise<PerPersonKpi> {
  return fetchPerPerson(tx, clampedUsage(scope.usageScope('teammate_id')), range, opts)
}

export interface VendorSplit {
  claudeUsd: number
  copilotUsd: number
  codexUsd: number
  otherUsd: number
}

export async function fetchRegionalVendorSplit(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
): Promise<VendorSplit> {
  const [r] = [
    ...(await tx.execute<{ claude: string; copilot: string; codex: string; other: string }>(sql`
      SELECT ${vendorSplitAggregates}
      FROM v_usage_rollup_current u
      WHERE ${scope.usageScope('u.teammate_id')}
        AND u.day >= ${range.startIso.slice(0, 10)}::date
        AND u.day <  ${range.endIso.slice(0, 10)}::date`)),
  ]
  return {
    claudeUsd: Number(r?.claude ?? 0),
    copilotUsd: Number(r?.copilot ?? 0),
    codexUsd: Number(r?.codex ?? 0),
    otherUsd: Number(r?.other ?? 0),
  }
}

export interface RankedRow {
  key: string
  label: string
  value: number
  spendClass: SpendClass
  isDefault: boolean
}

export async function fetchRegionalPractices(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
): Promise<RankedRow[]> {
  const rows = await tx.execute<{
    key: string | null
    label: string | null
    value: string
    is_default: boolean | null
  }>(sql`
    SELECT cou.cost_owning_unit_id::text AS key, cou.cost_owning_unit_name AS label,
           (cou.cost_owning_unit_code = 'default') AS is_default,
           COALESCE(SUM(u.cost_usd), 0)::text AS value
    FROM v_usage_rollup_current u
    LEFT JOIN v_org_unit_cost_owner cou ON cou.org_unit_id = u.org_unit_id
    WHERE ${scope.usageScope('u.teammate_id')}
      AND u.day >= ${range.startIso.slice(0, 10)}::date
      AND u.day <  ${range.endIso.slice(0, 10)}::date
    GROUP BY cou.cost_owning_unit_id, cou.cost_owning_unit_name, cou.cost_owning_unit_code
    ORDER BY SUM(u.cost_usd) DESC NULLS LAST`)
  return [...rows].map((r) => ({
    key: r.key ?? 'unattributed',
    label: r.label ?? 'Unattributed',
    value: Number(r.value),
    spendClass: 'indicative' as SpendClass,
    isDefault: r.is_default === true,
  }))
}

export interface RankedChargeRow {
  key: string
  label: string
  value: number | null
  chargeIncomplete?: ChargeGap
}

export async function fetchRegionalChargebackByCostCentre(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<RankedChargeRow[]> {
  const startDate = range.startIso.slice(0, 10)
  const endDate = range.endIso.slice(0, 10)
  const financeScope = scope.financeScope('region_id', 'cost_owning_unit_id')
  // why(provider): the per-person lines are all chargeable and the pooled ones join only once Copilot chargeback is validated.
  const lines = opts.copilotChargeback ? { chargeable: true } : { held: NOT_POOLED }
  const rows = await tx.execute<{
    cou_id: string | null
    label: string | null
    value: string | null
    priced: boolean
    unpriced: string
  }>(sql`
    WITH charges AS (
      SELECT cost_owning_unit_id, usd AS value, priced, unpriced
      FROM (${billRowsSql({ basis: 'charged', ...lines, window: { from: startDate, to: endDate }, scope: { where: financeScope }, groupBy: ['unit'] })}) b
    )
    SELECT c.cost_owning_unit_id::text AS cou_id, cou.display_name AS label,
           SUM(c.value)::text AS value, bool_and(c.priced) AS priced, SUM(c.unpriced)::text AS unpriced
    FROM charges c LEFT JOIN org_unit cou ON cou.id = c.cost_owning_unit_id
    GROUP BY c.cost_owning_unit_id, cou.display_name
    ORDER BY SUM(c.value) DESC NULLS LAST`)
  return [...rows].map((r) => {
    const c = chargeOf(r.value, r.priced, r.unpriced)
    return { key: r.cou_id ?? UNALLOCATED_KEY, label: r.label ?? UNALLOCATED_LABEL, value: c.usd, ...incompleteFlag(c) }
  })
}

export async function fetchRegionalDailyMetrics(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
  clock: ServerClock,
): Promise<DailyMetric[]> {
  return fetchDailyMetrics(
    tx,
    clampedUsage(scope.usageScope('u.teammate_id')),
    window,
    clock,
  )
}

export async function fetchRegionalUsageBudgetCoverage(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
): Promise<UsageBudgetCoverage> {
  return fetchUsageBudgetCoverage(
    tx,
    clampedUsage(scope.usageScope('u.teammate_id')),
    window,
    scope.scopeLabel,
  )
}

export async function fetchRegionalTierExposure(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
): Promise<TierExposure> {
  // why(perf): a deliberate sequential scan of the provider lane; indexed reads of a region's 60-day band were ten times slower.
  return fetchTierExposure(
    tx,
    clampedFinance(scope.financeScope('region_id', 'cost_owning_unit_id')),
    window,
    codexSourceOf(clampedUsage(scope.usageScope('u.teammate_id'))),
  )
}

export async function fetchRegionalChargebackTrend(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
  clock: ServerClock,
): Promise<ChargeDailyPoint[]> {
  return fetchChargebackTrend(
    tx,
    clampedFinance(scope.financeScope('region_id', 'cost_owning_unit_id')),
    window,
    clock,
  )
}


export async function fetchRegionalChargebackLaneTrend(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
): Promise<ChargeLanePoint[]> {
  return fetchChargebackLaneTrend(
    tx,
    clampedFinance(scope.financeScope('region_id', 'cost_owning_unit_id')),
    window,
  )
}

export async function fetchRegionalUsageWeeklyLanes(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
): Promise<UsageSurfaceWeeklyCell[]> {
  return fetchUsageWeeklyLanes(tx, clampedUsage(scope.usageScope('teammate_id')), window)
}

export async function fetchRegionalChargebackLanes(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<ChargebackLaneRow[]> {
  return fetchChargebackLanes(
    tx,
    clampedFinance(scope.financeScope('region_id', 'cost_owning_unit_id')),
    window,
    opts,
  )
}

export async function fetchRegionalChargebackDow(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
): Promise<ChargeDowBucket[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const rows = await tx.execute<{ dow: number; charge: string | null; priced: boolean; unpriced: string }>(sql`
    SELECT (EXTRACT(ISODOW FROM b.day)::int - 1) AS dow,
           SUM(b.usd)::text AS charge, bool_and(b.priced) AS priced, SUM(b.unpriced)::text AS unpriced
    FROM (${billRowsSql({ basis: 'charged', held: NOT_POOLED, window: { from: startDate, to: endDate }, scope: { where: scope.financeScope('region_id', 'cost_owning_unit_id') }, groupBy: ['day'] })}) b
    GROUP BY 1`)
  return fillDowBuckets(new Map([...rows].map((r) => [Number(r.dow), chargeOf(r.charge, r.priced, r.unpriced)])))
}

export async function fetchRegionalDrivers(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
  axis: RegionalDriverAxis,
  lens: SpendLens = 'usage',
  opts: { copilotChargeback?: boolean; people?: PeoplePageRequest; concentration?: boolean } = {},
): Promise<DriversResult> {
  return fetchDrivers(
    tx,
    clampedUsage(scope.usageScope('u.teammate_id')),
    range,
    axis,
    lens,
    {
      financeScope: clampedFinance(scope.financeScope('u.region_id', 'u.cost_owning_unit_id')),
      copilotChargeback: opts.copilotChargeback ?? false,
      offeredAxes: REGIONAL_DRIVER_AXES,
      people: opts.people,
      concentration: opts.concentration,
    },
  )
}

export type { TrendPoint } from './engine/trend-series'

export async function fetchRegionalTrend(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
): Promise<{ series: TrendPoint[]; windowDays: number }> {
  return fetchSpendTrend(tx, clampedUsage(scope.usageScope('u.teammate_id')), range)
}

export async function fetchRegionalProviderSplit(
  tx: Tx,
  scope: RegionalScope,
  range: UsageWindow,
): Promise<ProviderSplit> {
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
        COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${CLAUDE_CODE_TOOL}), 0)::text AS cc_spend,
        COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool = ${CLAUDE_CODE_TOOL})::int AS cc_users,
        COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${COPILOT_CLI_TOOL}), 0)::text AS cp_spend,
        COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool = ${COPILOT_CLI_TOOL})::int AS cp_users,
        COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${COPILOT_AGENT_TOOL}), 0)::text AS ca_spend,
        COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool = ${COPILOT_AGENT_TOOL})::int AS ca_users,
        COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${M365_COPILOT_TOOL}), 0)::text AS ms_spend,
        COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool = ${M365_COPILOT_TOOL})::int AS ms_users,
        ${m365Aggregates(sql`u.day`)},
        COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${CODEX_TOOL}), 0)::text AS codex_spend,
        COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool = ${CODEX_TOOL})::int AS codex_users,
        COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool NOT IN (${laneListSql(SECTION_A_USAGE_TOOLS)}) OR u.tool IS NULL), 0)::text AS ot_spend,
        COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool NOT IN (${laneListSql(SECTION_A_USAGE_TOOLS)}) OR u.tool IS NULL)::int AS ot_users
      FROM v_usage_rollup_current u
      WHERE ${scope.usageScope('u.teammate_id')}
        AND u.day >= ${range.startIso.slice(0, 10)}::date
        AND u.day <  ${range.endIso.slice(0, 10)}::date`)),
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

export async function fetchRegionalSeasonality(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
): Promise<{ weeks: string[]; cells: SeasonalityCell[] }> {
  const rows = await tx.execute<{ iso_week: string; dow: number; value: string }>(sql`
    SELECT to_char(u.day, 'IYYY-"W"IW') AS iso_week,
           (EXTRACT(ISODOW FROM u.day)::int - 1) AS dow,
           COALESCE(SUM(u.cost_usd), 0)::text AS value
    FROM v_usage_rollup_current u
    WHERE ${scope.usageScope('u.teammate_id')}
      AND u.day >= ${window.startIso.slice(0, 10)}::date
      AND u.day <  ${window.endIso.slice(0, 10)}::date
    GROUP BY 1, 2
    ORDER BY 1, 2`)
  return buildSeasonality([...rows])
}

export async function fetchRegionalActiveTrend(
  tx: Tx,
  scope: RegionalScope,
  window: UsageWindow,
): Promise<ActiveTrendPoint[]> {
  return fetchActiveTrend(tx, clampedUsage(scope.usageScope('u.teammate_id')), window)
}

export interface RegionalException {
  teammateId: string
  name: string
  currentWeekUsd: number
  baselineMeanUsd: number
  deltaPct: number
  isActive: boolean
  isProvisional: boolean
}

export async function fetchRegionalExceptions(
  tx: Tx,
  scope: RegionalScope,
  threshold: number,
  now: Date,
  limit = 25,
): Promise<RegionalException[]> {
  const nowIso = now.toISOString()
  const rows = await tx.execute<{
    teammate_id: string
    name: string
    current_week_usd: string
    rolling_mean_usd: string
    drill_is_active: boolean | null
    drill_is_provisional: boolean | null
  }>(sql`
    WITH weekly AS (
      -- why(perf): read the rollup, not the live view; the week lower bound is exact at UTC midnight.
      SELECT u.teammate_id,
             date_trunc('week', u.day::timestamp)::date AS week_start,
             SUM(u.cost_usd) AS week_usd,
             bool_or(${rollupUnpriced('u')} > 0) AS unpriced
      FROM v_usage_rollup_current u
      WHERE ${scope.usageScope('u.teammate_id')}
        AND u.day >= (date_trunc('week', ${nowIso}::timestamptz) - INTERVAL '4 weeks')::date
      GROUP BY u.teammate_id, date_trunc('week', u.day::timestamp)
    ),
    velocity AS (
      SELECT teammate_id,
             COALESCE(SUM(week_usd) FILTER (WHERE week_start = date_trunc('week', ${nowIso}::timestamptz)::date), 0) AS current_week_usd,
             AVG(week_usd) FILTER (WHERE week_start < date_trunc('week', ${nowIso}::timestamptz)::date) AS rolling_mean_usd,
             bool_or(unpriced) AS unpriced
      FROM weekly GROUP BY teammate_id
    )
    SELECT v.teammate_id::text AS teammate_id, COALESCE(t.display_name, t.email) AS name,
           v.current_week_usd::text AS current_week_usd,
           COALESCE(v.rolling_mean_usd, 0)::text AS rolling_mean_usd,
           ${TEAMMATE_DRILL_FACTS}
    FROM velocity v JOIN teammate t ON t.id = v.teammate_id
    WHERE v.rolling_mean_usd IS NOT NULL AND v.rolling_mean_usd > 0 AND NOT v.unpriced
      AND (v.current_week_usd - v.rolling_mean_usd) / v.rolling_mean_usd >= ${threshold}
    ORDER BY (v.current_week_usd - v.rolling_mean_usd) / v.rolling_mean_usd DESC
    LIMIT ${limit}`)
  return [...rows].map((r) => {
    const current = Number(r.current_week_usd)
    const mean = Number(r.rolling_mean_usd)
    return {
      teammateId: r.teammate_id,
      name: r.name,
      currentWeekUsd: current,
      baselineMeanUsd: mean,
      deltaPct: mean > 0 ? (current - mean) / mean : 0,
      ...teammateDrillFacts(r),
    }
  })
}

function usd(n: number): string {
  return n.toFixed(2)
}

export function driversToCsv(
  rows: DriverRow[],
  meta: {
    month: string
    asOfDate: string | null
    axis: string
    scopeLabel: string
    lane: MeasureLane
    billedLane?: BilledLaneMeta
    chargebackCoverage?: ChargebackCoverage
  },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope regional drivers · axis=${meta.axis} · lane=${meta.lane} · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'} · scope=${meta.scopeLabel}`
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

const TREND_CSV_LABELS: Record<TrendPoint['key'], string> = {
  'claude-code': 'Claude Code',
  'copilot-cli': 'GitHub Copilot',
  'copilot-agent': 'Copilot Coding Agent',
  'm365-copilot': MICROSOFT_LANE_LABEL,
  [CODEX_TOOL]: CODEX_LABEL,
  other: 'Other',
}

export function trendToCsv(
  series: TrendPoint[],
  meta: { month: string; asOfDate: string | null; scopeLabel: string },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope regional trend · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'} · scope=${meta.scopeLabel}`
    ),
    'day,vendor,spend_usd',
    ...series.map((s) => `${s.day},${csvEscape(TREND_CSV_LABELS[s.key])},${usd(s.value)}`),
  ]
  return lines.join('\n') + '\n'
}

export function practicesToCsv(
  rows: RankedRow[],
  meta: { month: string; asOfDate: string | null; scopeLabel: string },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope regional practices · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'} · scope=${meta.scopeLabel}`
    ),
    'practice,spend_usd,spend_class',
    ...rows.map((r) => `${csvEscape(r.label)},${usd(r.value)},${csvEscape(r.spendClass)}`),
  ]
  return lines.join('\n') + '\n'
}
