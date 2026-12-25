import { sql, type SQL } from 'drizzle-orm'
import { reportMonthFloor } from './month-floor'
import { vendorSplitAggregates } from './vendor-split'
import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { orgSubtreeScopePredicate } from '../auth/org-subtree-scope'
import { clampedUsage, type UsageScope } from './engine/scope'
import { unitUsageByUnit, unitM365ByUnit } from '../usage/usage-unit-daily'
import { m365DisclosureOf, type M365AggregateRow, rollupLive, liveOf } from '../usage/m365-lane'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { CODEX_LABEL, codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { unitsWithUnpricedRateCardSql } from '../usage/spend/unpriced'
import {
  fetchPeoplePage,
  PEOPLE_FIRST_PAGE,
  type PeoplePageMeta,
  type PeoplePageRequest,
} from './engine/people-page'
import { fetchKpiCore, type ReportKpiCore } from './engine/kpis'
import { fetchPerPerson, type PerPersonKpi } from './engine/per-person'
import { fetchDailyMetrics, fetchUsageWeeklyLanes } from './engine/usage-series'
import { fetchChargebackTrend } from './engine/chargeback-series'
import { fetchUsageBudgetCoverage } from './engine/usage-coverage'
import { fetchSpendTrend, fetchActiveTrend, type TrendPoint } from './engine/trend-series'

import {
  TEAMMATE_DRILL_FACTS_AGG,
  foldTeammateDrillFacts,
  teammateDrillDims,
  NO_TEAMMATE_DRILL_FACTS,
} from './teammate-drill-facts'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { toolToVendor, VENDOR_LANES, VENDOR_LABELS, type Vendor } from '../../shared/usage/vendor'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from '../usage/provider-retention'
import { modelDriverLabel, modelDriverKey } from '../../shared/reports/model-attribution'
import { forecastForMonth } from '../reports/forecast'
import { exhaustionDate } from '../usage/projections'
import { monthKeyUtc } from '../utils/period'
import { completeProjectAxisPopulation } from '../usage/complete-spend'
import {
  isMonthAlignedWindow,
  foldDriverBreakdown,
  driverSurfaceBreakdown,
  driverProvenanceBreakdown,
  driverProvenanceCsvCells,
  driverSurfaceMixCsvCell,
  driverProjectCsvCells,
  DRIVER_PROJECT_CSV_COLUMNS,
  type UsageWindow,
} from './params'
import {
  costCentreBudgetState,
  type DriverRow,
  type Forecast,
  MODEL_TIER_BANDS,
  MODEL_TIER_LABELS,
  type SpendClass,
  type CostCentreScope,
  type CostCentreSummary,
  type DriverTierAmount,
  type ModelTierBand,
  type OverSoftCap,
  type DailyMetric,
  type ChargeDailyPoint,
  type UsageBudgetCoverage,
  type ActiveTrendPoint,
  type UsageSurfaceWeeklyCell,
} from '../../shared/reports/types'
import type { ServerClock } from '../../shared/reports/clock'
import { fetchCatalog, resolveTier, type CatalogEntry } from '../usage/insights'
import { clampedFinance } from './engine/scope'
import { fetchTierExposure } from './engine/tier-exposure'
import type { TierExposure } from '../../shared/reports/tier-exposure'
import {
  BU_LABEL,
  NO_PROJECT_ROW_KEY,
  NO_PROJECT_ROW_LABEL,
  NO_PROJECT_ROW_NOTE,
  NOT_BROKEN_DOWN_ROW_KEY,
  NOT_BROKEN_DOWN_ROW_LABEL,
  driverCsvLabel,
  notBrokenDownNote,
} from '../../shared/reports/vocabulary'
import { UNTAGGED_KEY, UNTAGGED_LABEL, fetchProjectFacts, projectFactsDims } from './engine/budget-axis'
import { fetchSplitAxis } from './engine/split-axis'
import { SPLIT_AXES, isSplitAxis, type SplitAxis } from '../../shared/reports/split-axes'
import { poolRowsOfWindow } from '../projects/pool-month'
import { billRowsSql } from '../usage/spend/billed'
import { addCharges, chargeCsv, chargeOf, incompleteFlag, knownCharge, UNKNOWN_CHARGE, type Charge } from '../usage/spend/charge'
import type { ChargeGap } from '../../shared/usage/charge-gap'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface CostCentreCaller {
  role: string
  regionId: string
  teammateId: string
  orgPath: string
}

export interface CostCentreRef {
  id: string
  code: string
  displayName: string
  regionId: string
  regionCode: string
}

export interface VisibleCostCentre extends CostCentreRef {
  regionName?: string
  owned: boolean
}

export const COST_CENTRE_DRILL_AXES = ['project', 'teammate', 'model', 'surface', ...SPLIT_AXES] as const
export type CostCentreDrillAxis = (typeof COST_CENTRE_DRILL_AXES)[number]

export async function fetchVisibleCostCentres(
  tx: Tx,
  opts?: { unbounded?: boolean; ownerOnly?: boolean },
): Promise<VisibleCostCentre[]> {
  const ownerClause = sql`EXISTS (
        SELECT 1 FROM cou_owner co
        WHERE co.org_unit_id = ou.id
          AND co.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
          AND co.revoked_at IS NULL)`
  // why(rbac): ownerOnly uses the ownership arm alone: the subtree predicate is TRUE for global-finops and would widen an ungranted caller to every cost centre.
  const scopeClause = opts?.unbounded
    ? sql`TRUE`
    : opts?.ownerOnly
      ? ownerClause
      : sql`( ${orgSubtreeScopePredicate('ou')} OR ${ownerClause} )`
  const rows = await tx.execute<{
    id: string
    code: string
    display_name: string
    region_id: string
    region_code: string
    region_name: string
    owned: boolean
  }>(sql`
    SELECT ou.id::text AS id, ou.code, ou.display_name,
           ou.region_id::text AS region_id, r.code AS region_code,
           r.display_name AS region_name,
           ${ownerClause} AS owned
    FROM org_unit ou JOIN region r ON r.id = ou.region_id
    WHERE ou.is_cost_owning_unit = TRUE AND ou.retired_at IS NULL
      AND ${scopeClause}
    ORDER BY r.code, ou.display_name`)
  return [...rows].map((r) => ({
    id: r.id,
    code: r.code,
    displayName: r.display_name,
    regionId: r.region_id,
    regionCode: r.region_code,
    regionName: r.region_name,
    owned: r.owned === true,
  }))
}

export function costCentreScope(ccs: VisibleCostCentre[], homeRegionId?: string | null): CostCentreScope {
  const options = ccs.map((c) => ({
    id: c.id,
    displayName: c.displayName,
    regionCode: c.regionCode,
    ...(c.regionName ? { regionName: c.regionName } : {}),
    owned: c.owned,
  }))
  const landing = ccs.find((c) => c.owned) ?? ccs.find((c) => c.regionId === homeRegionId) ?? ccs[0] ?? null
  return {
    options,
    defaultCcId: landing?.id ?? null,
    scopeLabel: landing?.displayName ?? null,
  }
}

export async function resolveCostCentreDrill(
  tx: Tx,
  caller: CostCentreCaller,
  ccId: string,
  opts?: { unbounded?: boolean; ownerOnly?: boolean },
): Promise<CostCentreRef> {
  const scopeClause = opts?.unbounded
    ? sql`TRUE`
    : opts?.ownerOnly
      ? sql`FALSE`
      : orgSubtreeScopePredicate('ou')
  const ownerClause = sql`EXISTS (
    SELECT 1 FROM cou_owner co
    WHERE co.org_unit_id = ou.id
      AND co.teammate_id = ${caller.teammateId}::uuid
      AND co.revoked_at IS NULL)`
  // why(security): The ownership/region test is part of the resolving query so a missing, retired and foreign centre all give the same 403 (no existence oracle).
  const rows = await tx.execute<{
    id: string
    code: string
    display_name: string
    region_id: string
    region_code: string
  }>(sql`
    SELECT ou.id::text AS id, ou.code, ou.display_name,
           ou.region_id::text AS region_id, r.code AS region_code
    FROM org_unit ou JOIN region r ON r.id = ou.region_id
    WHERE ou.id = ${ccId}::uuid AND ou.is_cost_owning_unit = TRUE AND ou.retired_at IS NULL
      AND ( ${scopeClause} OR ${ownerClause} )
    LIMIT 1`)
  const cc = [...rows][0]
  if (!cc) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/forbidden',
        title: 'Forbidden',
        status: 403,
        detail: 'Business Unit not in your scope',
      },
    })
  }
  return {
    id: cc.id,
    code: cc.code,
    displayName: cc.display_name,
    regionId: cc.region_id,
    regionCode: cc.region_code,
  }
}

export interface CostCentreCard {
  id: string
  code: string
  displayName: string
  regionCode: string
  burnUsd: number
  chargeUsd: number | null
  chargeIncomplete?: ChargeGap
  allocationUsd: number
  utilisation: number | null
  exhaustionDate: string | null
  forecast: Forecast | null
  asOfDate: string | null
  burnIncomplete?: string
  // why(invariant): set when a floor alone already reaches the budget, which stays true with usage left to price.
  overBudget?: true
  m365?: { indicativeUsd: number; credits: number; dollarsIncomplete?: string }
}

export interface CostCentreCardsResult {
  cards: CostCentreCard[]
  asOfDate: string | null
  monthFloor: string | null
  copilotChargebackPartialMonth: boolean
}

async function fetchChargeByCc(
  tx: Tx,
  ccIds: string[],
  window: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<Map<string, Charge>> {
  if (ccIds.length === 0) return new Map()
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)

  const personRows = await tx.execute<{ cc_id: string; usd: string | null; priced: boolean; unpriced: string }>(sql`
    SELECT b.cost_owning_unit_id::text AS cc_id, b.usd::text AS usd, b.priced, b.unpriced
    FROM (${billRowsSql({ basis: 'charged', held: 'person', window: { from: startDate, to: endDate }, scope: { unitIds: ccIds }, groupBy: ['unit'] })}) b`)
  const chargeByCc = new Map([...personRows].map((r) => [r.cc_id, chargeOf(r.usd, r.priced, r.unpriced)]))
  return await addCopilotPool(tx, chargeByCc, ccIds, window, opts)
}

async function addCopilotPool(
  tx: Tx,
  chargeByCc: Map<string, Charge>,
  ccIds: string[],
  window: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<Map<string, Charge>> {
  if (!(opts.copilotChargeback && isMonthAlignedWindow(window))) return chargeByCc
  const copilotRows = await tx.execute<{ cc_id: string; copilot: string }>(sql`
    SELECT b.cost_owning_unit_id::text AS cc_id, b.usd::text AS copilot
    FROM (${billRowsSql({ basis: 'charged', held: 'pool', chargeable: true, window: { from: window.startIso.slice(0, 10), to: window.endIso.slice(0, 10) }, scope: { unitIds: ccIds }, groupBy: ['unit'] })}) b`)
  for (const r of copilotRows) {
    chargeByCc.set(r.cc_id, addCharges(chargeByCc.get(r.cc_id), knownCharge(Number(r.copilot))))
  }
  return chargeByCc
}

export async function fetchCostCentreCharge(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  opts: { copilotChargeback: boolean; person?: Charge },
): Promise<{ chargeUsd: number | null; chargeIncomplete?: ChargeGap; copilotChargebackPartialMonth: boolean }> {
  const byCc =
    opts.person === undefined
      ? await fetchChargeByCc(tx, [ccId], window, opts)
      : await addCopilotPool(tx, new Map([[ccId, opts.person]]), [ccId], window, opts)
  const charge = byCc.get(ccId) ?? knownCharge(0)
  return {
    chargeUsd: charge.usd,
    ...incompleteFlag(charge),
    copilotChargebackPartialMonth: opts.copilotChargeback && !isMonthAlignedWindow(window),
  }
}

export async function fetchCostCentreCards(
  tx: Tx,
  ccs: CostCentreRef[],
  window: UsageWindow,
  monthCtx: { month: string; now: Date } | null,
  opts: {
    copilotChargeback: boolean
    m365?: boolean
  },
): Promise<CostCentreCardsResult> {
  if (ccs.length === 0)
    return {
      cards: [],
      asOfDate: null,
      monthFloor: null,
      copilotChargebackPartialMonth: opts.copilotChargeback && !isMonthAlignedWindow(window),
    }
  const ids = sql`ARRAY[${sql.join(
    ccs.map((c) => sql`${c.id}::uuid`),
    sql`, `,
  )}]`

  const days = { from: window.startIso.slice(0, 10), to: window.endIso.slice(0, 10) }
  // why(perf): whether a unit's spend leaves out usage with no price rides the read of that spend, so the page asks no more statements.
  const burnRows = await tx.execute<{ unit_id: string; usd: string; as_of: string | null; unpriced: boolean }>(sql`
    SELECT COALESCE(b.unit_id, f.unit_id) AS unit_id, COALESCE(b.usd, '0') AS usd, b.as_of, f.unit_id IS NOT NULL AS unpriced
      FROM (${unitUsageByUnit(ids, days)}) b
      FULL JOIN (${unitsWithUnpricedRateCardSql(ids, days)}) f ON f.unit_id = b.unit_id`)
  const burnByCc = new Map<string, { burn: number; asOf: string | null }>()
  for (const r of burnRows) burnByCc.set(r.unit_id, { burn: Number(r.usd), asOf: r.as_of })

  const m365Rows =
    opts.m365 === false
      ? []
      : await tx.execute<{ unit_id: string; usd: string } & M365AggregateRow>(
          unitM365ByUnit(ids, { from: window.startIso.slice(0, 10), to: window.endIso.slice(0, 10) }),
        )
  const m365ByCc = new Map<string, { indicativeUsd: number; credits: number; dollarsIncomplete?: string }>()
  for (const r of m365Rows) {
    const d = m365DisclosureOf(r)
    if (!d) continue
    const note = m365IncompleteNote(d.unpricedMonths)
    m365ByCc.set(r.unit_id, { indicativeUsd: Number(r.usd), credits: d.credits, ...(note ? { dollarsIncomplete: note } : {}) })
  }

  const unpricedRate = new Set([...burnRows].filter((r) => r.unpriced === true).map((r) => r.unit_id))

  const isMonthAligned = isMonthAlignedWindow(window)
  const chargeByCc = await fetchChargeByCc(tx, ccs.map((c) => c.id), window, opts)
  const copilotChargebackPartialMonth = opts.copilotChargeback && !isMonthAligned

  const allocRows = await tx.execute<{ cc_id: string; alloc: string }>(sql`
    SELECT p.cost_owning_unit_id::text AS cc_id, COALESCE(SUM(c.budget_usd), 0)::text AS alloc
    FROM project p
    CROSS JOIN LATERAL (${poolRowsOfWindow(sql`p.id`, window)}) c
    WHERE p.cost_owning_unit_id = ANY(${ids})
    GROUP BY p.cost_owning_unit_id`)
  const allocByCc = new Map<string, number>()
  for (const r of allocRows) allocByCc.set(r.cc_id, Number(r.alloc))

  const floorMonth = await reportMonthFloor(tx, {
    key: `cost-centres:${ccs.map((c) => c.id).sort().join(',')}`,
    where: sql`u.cost_owning_unit_id = ANY(${ids})`,
    units: ids,
  })

  const isCurrentMonth = monthCtx != null && monthCtx.month === monthKeyUtc(monthCtx.now)
  let scopeAsOf: string | null = null
  const cards: CostCentreCard[] = ccs.map((cc) => {
    const b = burnByCc.get(cc.id)
    const credits = m365ByCc.get(cc.id)?.dollarsIncomplete
    const why = [
      ...(credits ? [`Microsoft 365 Copilot ${credits}`] : []),
      ...(unpricedRate.has(cc.id) ? [`${CODEX_LABEL} has no price for some usage`] : []),
    ]
    const burnIncomplete = why.length > 0 ? why.join('; ') : undefined
    const burnUsd = burnIncomplete ? codexLowerBoundUsd(b?.burn ?? 0) : (b?.burn ?? 0)
    const asOfDate = b?.asOf ?? null
    if (asOfDate && (!scopeAsOf || asOfDate > scopeAsOf)) scopeAsOf = asOfDate
    const allocationUsd = allocByCc.get(cc.id) ?? 0
    const charge = chargeByCc.get(cc.id) ?? knownCharge(0)

    const asOf = asOfDate ? new Date(`${asOfDate}T00:00:00.000Z`) : null
    const forecast = monthCtx && !burnIncomplete
      ? forecastForMonth({ requestedMonth: monthCtx.month, now: monthCtx.now, asOf, meteredMtdUsd: burnUsd })
      : null
    const exhaustion = isCurrentMonth && !burnIncomplete ? exhaustionDate(burnUsd, allocationUsd, monthCtx!.now) : null

    return {
      id: cc.id,
      code: cc.code,
      displayName: cc.displayName,
      regionCode: cc.regionCode,
      burnUsd,
      chargeUsd: charge.usd,
      ...incompleteFlag(charge),
      allocationUsd,
      utilisation: allocationUsd > 0 && !burnIncomplete ? burnUsd / allocationUsd : null,
      ...(burnIncomplete && allocationUsd > 0 && burnUsd >= allocationUsd ? { overBudget: true as const } : {}),
      exhaustionDate: exhaustion,
      forecast,
      asOfDate,
      ...(m365ByCc.has(cc.id) ? { m365: m365ByCc.get(cc.id)! } : {}),
      ...(burnIncomplete ? { burnIncomplete } : {}),
    }
  })
  cards.sort((a, b) => b.burnUsd - a.burnUsd)

  return {
    cards,
    asOfDate: scopeAsOf,
    monthFloor: floorMonth,
    copilotChargebackPartialMonth,
  }
}

export function summariseCostCentres(
  cards: CostCentreCard[],
  asOfDate: string | null,
): CostCentreSummary {
  let totalBurnUsd = 0
  let totalAllocationUsd = 0
  let countOverBudget = 0
  let countNearBudget = 0
  let countOnTrack = 0
  let countNotStarted = 0
  let countNoAllocation = 0
  for (const c of cards) {
    totalBurnUsd += c.burnUsd
    totalAllocationUsd += c.allocationUsd
    // why(invariant): a floor under its budget has no standing, so it is counted in none of them.
    if (c.burnIncomplete && !c.overBudget) continue
    switch (c.overBudget ? 'over' : costCentreBudgetState(c.utilisation)) {
      case 'over':
        countOverBudget++
        break
      case 'warn':
        countNearBudget++
        break
      case 'ok':
        countOnTrack++
        break
      case 'not-started':
        countNotStarted++
        break
      case 'none':
        countNoAllocation++
        break
    }
  }
  const burnLowerBound = cards.some((c) => c.burnIncomplete)
  return {
    totalBurnUsd: burnLowerBound ? codexLowerBoundUsd(totalBurnUsd) : totalBurnUsd,
    ...(burnLowerBound ? { burnLowerBound: true as const } : {}),
    totalAllocationUsd,
    countOverBudget,
    countNearBudget,
    countOnTrack,
    countNotStarted,
    countNoAllocation,
    asOfDate,
  }
}

export interface CostCentreBurnDrill {
  burnUsd: number
  asOf: string | null
  vendor: { claudeUsd: number; copilotUsd: number; codexUsd: number; otherUsd: number }
}

export async function fetchCostCentreBurnDrill(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<CostCentreBurnDrill> {
  const [row] = [
    ...(await tx.execute<{
      burn: string
      as_of: string | null
      claude: string
      copilot: string
      codex: string
      other: string
    }>(sql`
      SELECT COALESCE(SUM(u.cost_usd), 0)::text AS burn,
             to_char(MAX(u.day), 'YYYY-MM-DD') AS as_of,
             ${vendorSplitAggregates}
      FROM ${ccRollupFrom(ccId)}
      WHERE ${ccRollupClamp(ccId)} AND ${rollupDays(window)}`)),
  ]
  return {
    burnUsd: Number(row?.burn ?? 0),
    asOf: row?.as_of ?? null,
    vendor: {
      claudeUsd: Number(row?.claude ?? 0),
      copilotUsd: Number(row?.copilot ?? 0),
      codexUsd: Number(row?.codex ?? 0),
      otherUsd: Number(row?.other ?? 0),
    },
  }
}

// why(invariant): the project budgets of the window's UTC months added up (poolRowsOfWindow), as the spend beside them is the window's.
export async function fetchCostCentreProjectBudgets(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<Map<string, number>> {
  const rows = await tx.execute<{ project_id: string; alloc: string }>(sql`
    SELECT p.id::text AS project_id, COALESCE(SUM(c.budget_usd), 0)::text AS alloc
    FROM project p
    CROSS JOIN LATERAL (${poolRowsOfWindow(sql`p.id`, window)}) c
    WHERE p.cost_owning_unit_id = ${ccId}::uuid
    GROUP BY p.id`)
  return new Map([...rows].map((r) => [r.project_id, Number(r.alloc)]))
}

// why(invariant): the unit's project budgets over the window's UTC months (poolRowsOfWindow); a caller judging this month passes this month's window from its server clock.
export async function fetchCostCentreAllocation(tx: Tx, ccId: string, window: UsageWindow): Promise<number> {
  const [row] = [
    ...(await tx.execute<{ alloc: string }>(sql`
      SELECT COALESCE(SUM(c.budget_usd), 0)::text AS alloc
      FROM project p
      CROSS JOIN LATERAL (${poolRowsOfWindow(sql`p.id`, window)}) c
      WHERE p.cost_owning_unit_id = ${ccId}::uuid`)),
  ]
  return Number(row?.alloc ?? 0)
}

export async function fetchCostCentreTierExposure(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<TierExposure> {
  return fetchTierExposure(tx, clampedFinance(ccProviderFactClamp(ccId)), window, { from: ccRollupFrom(ccId), where: ccRollupClamp(ccId) })
}

// why(perf): Written on base-table columns so an index serves the clamp.
export function ccProviderFactClamp(ccId: string): SQL {
  return sql`(
    (teammate_id IS NULL AND stamped_cost_owning_unit_id = ${ccId}::uuid)
    OR teammate_id = ANY(ARRAY(
          SELECT pt.id FROM teammate pt
          JOIN v_org_unit_cost_owner pc ON pc.org_unit_id = pt.org_unit_id
          WHERE pc.cost_owning_unit_id = ${ccId}::uuid))
  )`
}

export { NO_PROJECT_ROW_KEY, NO_PROJECT_ROW_LABEL }

export async function fetchCostCentreProjectShare(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<Map<string, number>> {
  const rows = await tx.execute<{ project_id: string; share: string }>(sql`
    SELECT u.project_id::text AS project_id, COALESCE(SUM(u.cost_usd), 0)::text AS share
    FROM ${ccRollupFrom(ccId)}
    WHERE ${ccRollupClamp(ccId)}
      -- lane-project-ok: rollup rows, where the project is a stored column
      AND u.project_id IS NOT NULL
      AND ${rollupDays(window)}
    GROUP BY u.project_id`)
  return new Map([...rows].map((r) => [r.project_id, Number(r.share)]))
}

export async function fetchCostCentreTeammateTierMix(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<Map<string, DriverTierAmount[]>> {
  const rows = await tx.execute<{ teammate_id: string | null; model: string | null; value: string }>(sql`
    SELECT u.teammate_id::text AS teammate_id, u.model AS model,
           COALESCE(SUM(u.cost_usd), 0)::text AS value
    FROM ${ccRollupFrom(ccId)}
    WHERE ${ccRollupClamp(ccId)}
      AND u.model IS NOT NULL
      AND ${rollupDays(window)}
    GROUP BY u.teammate_id, u.model`)
  return foldTeammateTierMix([...rows], await fetchCatalog(tx))
}

export function foldTeammateTierMix(
  rows: readonly { teammate_id: string | null; model: string | null; value: string }[],
  catalog: readonly CatalogEntry[],
): Map<string, DriverTierAmount[]> {
  const cat = [...catalog]
  const bandCache = new Map<string, ModelTierBand>()
  const bandOf = (model: string): ModelTierBand => {
    const hit = bandCache.get(model)
    if (hit) return hit
    const band = (resolveTier(model, cat) ?? 'unclassified') as ModelTierBand
    bandCache.set(model, band)
    return band
  }
  const byTeammate = new Map<string, Map<ModelTierBand, number>>()
  for (const r of rows) {
    if (!r.teammate_id || !r.model) continue
    const usd = Number(r.value)
    if (!usd) continue
    let bands = byTeammate.get(r.teammate_id)
    if (!bands) {
      bands = new Map<ModelTierBand, number>()
      byTeammate.set(r.teammate_id, bands)
    }
    const band = bandOf(r.model)
    bands.set(band, (bands.get(band) ?? 0) + usd)
  }
  const out = new Map<string, DriverTierAmount[]>()
  for (const [teammateId, bands] of byTeammate) {
    out.set(
      teammateId,
      MODEL_TIER_BANDS.filter((b) => bands.has(b)).map((band) => ({
        band,
        label: MODEL_TIER_LABELS[band],
        usd: bands.get(band)!,
      })),
    )
  }
  return out
}

export function ccRollupClamp(ccId: string): SQL {
  return sql`(
    (u.usage_provenance <> 'provider-usage' AND u.cost_owning_unit_id = ${ccId}::uuid)
    OR (u.usage_provenance = 'provider-usage' AND u.teammate_id = ANY(ARRAY(
          SELECT pt.id FROM teammate pt
          JOIN v_org_unit_cost_owner pc ON pc.org_unit_id = pt.org_unit_id
          WHERE pc.cost_owning_unit_id = ${ccId}::uuid)))
  )`
}

export function ccRollupHalves(
  ccId: string,
  relation: 'usage_rollup_daily' | 'v_usage_rollup_current',
  unitCol: 'cost_owning_unit_id' | 'stamped_cost_owning_unit_id',
): SQL {
  const rel = relation === 'usage_rollup_daily' ? rollupLive : sql.raw(relation)
  return sql`
    SELECT * FROM ${rel}
     WHERE usage_provenance <> 'provider-usage' AND ${sql.raw(unitCol)} = ${ccId}::uuid
    UNION ALL
    SELECT * FROM ${rel}
     WHERE usage_provenance = 'provider-usage' AND teammate_id = ANY(ARRAY(
           SELECT pt.id FROM teammate pt
           JOIN v_org_unit_cost_owner pc ON pc.org_unit_id = pt.org_unit_id
           WHERE pc.cost_owning_unit_id = ${ccId}::uuid))`
}

export function ccRollupFrom(ccId: string): SQL {
  return sql`(${ccRollupHalves(ccId, 'usage_rollup_daily', 'cost_owning_unit_id')}) AS u`
}

export function rollupDays(window: UsageWindow): SQL {
  return sql`u.day >= ${window.startIso.slice(0, 10)}::date AND u.day < ${window.endIso.slice(0, 10)}::date`
}

async function fetchCostCentrePeople(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  req: PeoplePageRequest,
): Promise<CostCentreBurnDriversResult> {
  const clamp = ccRollupClamp(ccId)
  const days = rollupDays(window)
  type BreakdownRaw = {
    key: string | null
    label: string | null
    tool: string | null
    provenance: string | null
    value: string
    drill_is_active: boolean | null
    drill_is_provisional: boolean | null
  }
  const everyone = req.limit === 'all'
  const page = everyone
    ? null
    : await fetchPeoplePage(
        tx,
        sql`
          SELECT u.teammate_id::text AS key, COALESCE(t.display_name, t.email, 'Unattributed') AS label,
                 concat_ws(' ', t.display_name, t.email) AS search,
                 COALESCE(SUM(u.cost_usd), 0) AS usd
          FROM ${ccRollupFrom(ccId)} JOIN teammate t ON t.id = u.teammate_id
          WHERE ${clamp} AND ${days}
          GROUP BY u.teammate_id, t.display_name, t.email`,
        req,
        {
          detail: sql`
            SELECT jsonb_build_object(
              'g', (SELECT COALESCE(jsonb_agg(to_jsonb(g)), '[]'::jsonb) FROM (
                      SELECT u.tool AS tool, u.usage_provenance AS provenance,
                             COALESCE(SUM(u.cost_usd), 0)::text AS value,
                             ${TEAMMATE_DRILL_FACTS_AGG}
                      FROM ${rollupLive} u JOIN teammate t ON t.id = u.teammate_id
                      WHERE ${clamp} AND ${days} AND u.teammate_id = p.key::uuid
                      GROUP BY u.tool, u.usage_provenance) g),
              'm', (SELECT COALESCE(jsonb_agg(to_jsonb(m)), '[]'::jsonb) FROM (
                      SELECT u.model AS model, COALESCE(SUM(u.cost_usd), 0)::text AS value
                      FROM ${rollupLive} u
                      WHERE ${clamp} AND ${days} AND u.teammate_id = p.key::uuid AND u.model IS NOT NULL
                      GROUP BY u.model) m)
            ) AS detail`,
        },
      )

  let raws: BreakdownRaw[]
  let tierByKey: Map<string, DriverTierAmount[]>
  if (page) {
    raws = []
    const modelRows: { teammate_id: string | null; model: string | null; value: string }[] = []
    for (const p of page.rows) {
      const d = (p.detail ?? { g: [], m: [] }) as {
        g: Omit<BreakdownRaw, 'key' | 'label'>[]
        m: { model: string | null; value: string }[]
      }
      for (const g of d.g) raws.push({ ...g, key: p.key, label: p.label })
      for (const m of d.m) modelRows.push({ teammate_id: p.key, ...m })
    }
    tierByKey = modelRows.length ? foldTeammateTierMix(modelRows, await fetchCatalog(tx)) : new Map()
  } else {
    raws = [...(await tx.execute<BreakdownRaw>(sql`
      SELECT u.teammate_id::text AS key, COALESCE(t.display_name, t.email, 'Unattributed') AS label,
             u.tool AS tool, u.usage_provenance AS provenance,
             COALESCE(SUM(u.cost_usd), 0)::text AS value,
             ${TEAMMATE_DRILL_FACTS_AGG}
      FROM ${ccRollupFrom(ccId)} JOIN teammate t ON t.id = u.teammate_id
      WHERE ${clamp} AND ${days}
      GROUP BY u.teammate_id, t.display_name, t.email, u.tool, u.usage_provenance`))]
    tierByKey = await fetchCostCentreTeammateTierMix(tx, ccId, window)
  }

  const factsByKey = foldTeammateDrillFacts(raws, (r) => r.key)
  const byKey = foldDriverBreakdown(raws)
  const listed: { key: string; label: string | null; usd: number }[] = page
    ? page.rows.map((p) => ({ key: p.key, label: p.label, usd: Number(p.usd) }))
    : [...byKey.entries()]
        .map(([key, agg]) => ({ key, label: agg.label, usd: agg.total }))
        .sort((a, b) => b.usd - a.usd || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const headlineUsd = page ? page.meta.totalUsd : listed.reduce((a, r) => a + r.usd, 0)
  const meta: PeoplePageMeta = page
    ? page.meta
    : { total: listed.length, totalUsd: headlineUsd, matched: listed.length, restUsd: 0, nextCursor: null }
  const rows: DriverRow[] = listed.map((p) => {
    const agg = byKey.get(p.key)
    const tiers = tierByKey.get(p.key)
    return {
      key: p.key,
      label: p.label ?? agg?.label ?? 'Unattributed',
      usd: p.usd,
      sharePct: headlineUsd > 0 ? p.usd / headlineUsd : 0,
      spendClass: 'indicative' as SpendClass,
      indicativeReason: 'usage-not-yet-billed',
      surfaceBreakdown: driverSurfaceBreakdown(agg?.bySurface ?? new Map()),
      provenanceBreakdown: driverProvenanceBreakdown(agg?.byProvenance ?? new Map()),
      ...(tiers?.length ? { tierBreakdown: tiers } : {}),
      dims: teammateDrillDims(factsByKey.get(p.key) ?? NO_TEAMMATE_DRILL_FACTS),
    }
  })
  return { rows, headlineUsd, denominatorLabel: `${BU_LABEL} burn`, people: meta }
}

export interface CostCentreBurnDriversResult {
  rows: DriverRow[]
  headlineUsd: number
  denominatorLabel: string
  people?: PeoplePageMeta
  axisNote?: string
}

// why(invariant): the same relation, clamp and window as fetchCostCentreBurnDrill, so a split adds up to the burn above it.
async function fetchCostCentreSplit(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  axis: SplitAxis,
): Promise<CostCentreBurnDriversResult> {
  const split = await fetchSplitAxis(tx, axis, ccRollupFrom(ccId), sql`${ccRollupClamp(ccId)} AND ${rollupDays(window)}`)
  return {
    rows: split.rows,
    headlineUsd: split.headlineUsd,
    denominatorLabel: `${BU_LABEL} burn`,
    ...(split.axisNote ? { axisNote: split.axisNote } : {}),
  }
}

export async function fetchCostCentreSplits(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<Record<SplitAxis, CostCentreBurnDriversResult>> {
  const [projectType, activity] = await Promise.all(SPLIT_AXES.map((a) => fetchCostCentreSplit(tx, ccId, window, a)))
  return { 'project-type': projectType!, activity: activity! }
}

export async function fetchCostCentreBurnDrivers(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  axis: CostCentreDrillAxis,
  burnUsd: number,
  people?: PeoplePageRequest,
): Promise<CostCentreBurnDriversResult> {
  const win = sql`u.ts_event >= ${window.startIso}::timestamptz AND u.ts_event < ${window.endIso}::timestamptz`

  if (isSplitAxis(axis)) return fetchCostCentreSplit(tx, ccId, window, axis)

  if (axis === 'project') {
    const projectRows = await completeProjectAxisPopulation(tx, window, {
      // why(perf): Projects as a list on the rollup's project_id; an OR across the joined table can use no index.
      scope: sql`( u.project_id = ANY (ARRAY(SELECT pr.id FROM project pr WHERE pr.cost_owning_unit_id = ${ccId}::uuid))
                   OR (u.project_id IS NULL AND u.cost_owning_unit_id = ${ccId}::uuid) )`,
      source: 'rollup',
    })
    const [budgets, ccShare, facts] = await Promise.all([
      fetchCostCentreProjectBudgets(tx, ccId, window),
      fetchCostCentreProjectShare(tx, ccId, window),
      fetchProjectFacts(
        tx,
        projectRows.flatMap((r) => (r.projectId ? [r.projectId] : [])),
      ),
    ])
    const total = projectRows.reduce((a, r) => a + r.costUsd, 0)
    const rows: DriverRow[] = projectRows.flatMap((r): DriverRow[] => {
      const base = {
        sharePct: 0,
        spendClass: 'indicative' as SpendClass,
        indicativeReason: 'usage-not-yet-billed' as const,
      }
      const share = (usd: number) => (total > 0 ? usd / total : 0)
      if (r.projectId === null) {
        const untagged = r.costUsd - r.notTaggableUsd - r.notBrokenDownUsd
        const empty = r.notTaggableUsd <= 0 && r.notBrokenDownPeople === 0 && untagged <= 0
        return [
          ...(untagged > 0
            ? [{ ...base, key: UNTAGGED_KEY, label: UNTAGGED_LABEL, usd: untagged, sharePct: share(untagged) }]
            : []),
          ...(r.notTaggableUsd > 0 || empty
            ? [
                {
                  ...base,
                  key: NO_PROJECT_ROW_KEY,
                  label: NO_PROJECT_ROW_LABEL,
                  note: NO_PROJECT_ROW_NOTE,
                  usd: r.notTaggableUsd,
                  sharePct: share(r.notTaggableUsd),
                },
              ]
            : []),
          ...(r.notBrokenDownPeople > 0
            ? [
                {
                  ...base,
                  key: NOT_BROKEN_DOWN_ROW_KEY,
                  label: NOT_BROKEN_DOWN_ROW_LABEL,
                  note: notBrokenDownNote(r.notBrokenDownPeople),
                  usd: r.notBrokenDownUsd,
                  sharePct: share(r.notBrokenDownUsd),
                },
              ]
            : []),
        ]
      }
      return [
        {
          ...base,
          key: r.projectId,
          label: r.label ?? NO_PROJECT_ROW_LABEL,
          usd: r.costUsd,
          sharePct: share(r.costUsd),
          budgetUsd: budgets.get(r.projectId) ?? null,
          scopeShareUsd: ccShare.get(r.projectId) ?? 0,
          scopeShareLabel: `this ${BU_LABEL}`,
          ...(r.assignedUsd > 0 || r.assignedPeople > 0
            ? {
                assignedUsd: r.assignedUsd,
                assignedPeople: r.assignedPeople,
                assignedOtherUnitPeople: r.assignedOtherUnitPeople,
              }
            : {}),
          ...(r.code || facts.has(r.projectId)
            ? { dims: { ...(r.code ? { project_code: r.code } : {}), ...projectFactsDims(facts.get(r.projectId)) } }
            : {}),
        },
      ]
    })
    rows.sort((a, b) => b.usd - a.usd)
    return {
      rows,
      headlineUsd: total,
      denominatorLabel: `this ${BU_LABEL}'s projects, and burn on none`,
    }
  }

  if (axis === 'teammate') {
    return fetchCostCentrePeople(tx, ccId, window, people ?? { limit: PEOPLE_FIRST_PAGE, after: null, q: null })
  }

  if (axis === 'surface') {
    const raws = await tx.execute<{
      key: string | null
      label: string | null
      tool: string | null
      provenance: string | null
      value: string
    }>(sql`
      SELECT NULL::text AS key, NULL::text AS label, u.tool AS tool, u.usage_provenance AS provenance,
             COALESCE(SUM(u.cost_usd), 0)::text AS value
      FROM ${liveOf('v_resolved_usage_current')} u
      WHERE u.cost_owning_unit_id = ${ccId}::uuid AND ${win}
      GROUP BY u.tool, u.usage_provenance`)
    const folded = foldDriverBreakdown(raws).get('') ?? {
      label: null,
      total: 0,
      bySurface: new Map<Vendor, number>(),
      byProvenance: new Map<string, number>(),
    }
    const rows: DriverRow[] = [...folded.bySurface.entries()]
      .filter(([, usd]) => usd !== 0)
      .sort(([a], [b]) => VENDOR_LANES.indexOf(a) - VENDOR_LANES.indexOf(b))
      .map(([lane, usd]) => {
        const byProvenance = new Map<string, number>()
        for (const r of raws) {
          if (toolToVendor(r.tool) !== lane || !r.provenance) continue
          byProvenance.set(r.provenance, (byProvenance.get(r.provenance) ?? 0) + Number(r.value))
        }
        return {
          key: lane,
          label: VENDOR_LABELS[lane],
          usd,
          sharePct: burnUsd > 0 ? usd / burnUsd : 0,
          spendClass: 'indicative' as SpendClass,
          indicativeReason: 'usage-not-yet-billed' as const,
          provenanceBreakdown: driverProvenanceBreakdown(byProvenance),
        }
      })
    return { rows, headlineUsd: burnUsd, denominatorLabel: `${BU_LABEL} burn` }
  }

  interface Raw extends Record<string, unknown> {
    key: string | null
    label: string | null
    value: string
    provenance?: string | null
    gap_reason?: string | null
  }
  // why(invariant): below the provider archive floor the lane is gone and the live view's model split would change, so those days come from the rollup, which keeps the model rows, placed by the same rule (v_usage_rollup_current mirrors v_resolved_usage_current) so a re-home moves them the same way at every age.
  const grouped: Raw[] = [
    ...(await tx.execute<Raw>(sql`
      SELECT u.model AS key, u.model AS label, u.usage_provenance AS provenance,
             u.model_gap_reason AS gap_reason,
             COALESCE(SUM(u.cost_usd), 0)::text AS value
      FROM (
        SELECT v.model, v.usage_provenance, v.model_gap_reason, v.cost_usd
          FROM ${liveOf('v_resolved_usage_current')} v
         WHERE v.cost_owning_unit_id = ${ccId}::uuid
           AND v.ts_event >= ${window.startIso}::timestamptz AND v.ts_event < ${window.endIso}::timestamptz
           AND v.ts_event >= ((${PROVIDER_ARCHIVE_FLOOR_SQL})::timestamp AT TIME ZONE 'UTC')
        UNION ALL
        SELECT r.model, r.usage_provenance, r.model_gap_reason, r.cost_usd
          FROM v_usage_rollup_current r
         WHERE r.cost_owning_unit_id = ${ccId}::uuid
           AND r.day < ${PROVIDER_ARCHIVE_FLOOR_SQL}
           AND r.day >= ${window.startIso.slice(0, 10)}::date AND r.day < ${window.endIso.slice(0, 10)}::date
      ) u
      GROUP BY u.model, u.usage_provenance, u.model_gap_reason
      ORDER BY SUM(u.cost_usd) DESC NULLS LAST`)),
  ]
  const byKey = new Map<string, Raw & { provMap: Map<string, number> }>()
  for (const r of grouped) {
    const key = modelDriverKey(r.key, r.provenance, r.gap_reason)
    const usd = Number(r.value)
    const cur = byKey.get(key)
    if (cur) {
      cur.value = String(Number(cur.value) + usd)
      if (r.provenance) cur.provMap.set(r.provenance, (cur.provMap.get(r.provenance) ?? 0) + usd)
    } else {
      byKey.set(key, { ...r, provMap: new Map(r.provenance ? [[r.provenance, usd]] : []) })
    }
  }
  const raws = [...byKey.values()].sort((a, b) => Number(b.value) - Number(a.value))

  const rows: DriverRow[] = raws.map((r) => {
    const usd = Number(r.value)
    return {
      key: modelDriverKey(r.key, r.provenance, r.gap_reason),
      label: modelDriverLabel(r.key, r.provenance, r.gap_reason),
      usd,
      sharePct: burnUsd > 0 ? usd / burnUsd : 0,
      spendClass: 'indicative' as SpendClass,
      indicativeReason: 'usage-not-yet-billed',
      ...(r.gap_reason ? { gap_reason: r.gap_reason } : {}),
      ...(r.provMap.size ? { provenanceBreakdown: driverProvenanceBreakdown(r.provMap) } : {}),
    }
  })
  return { rows, headlineUsd: burnUsd, denominatorLabel: `${BU_LABEL} burn` }
}

export async function costCentreRosterScope(_tx: Tx, ccId: string): Promise<UsageScope> {
  return clampedUsage(sql`t.org_unit_id IN (
    SELECT d.id FROM org_unit d
      JOIN org_unit a ON a.id = ${ccId}::uuid
     WHERE d.path <@ a.path AND d.region_id = a.region_id)`)
}

export interface CostCentreHeroes {
  budgets: CostCentreBurnDriversResult
  people: CostCentreBurnDriversResult
}

export async function fetchCostCentreHeroes(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  burnUsd: number,
  peopleReq?: PeoplePageRequest,
): Promise<CostCentreHeroes> {
  const [budgets, people] = await Promise.all([
    fetchCostCentreBurnDrivers(tx, ccId, window, 'project', burnUsd),
    fetchCostCentreBurnDrivers(tx, ccId, window, 'teammate', burnUsd, peopleReq),
  ])
  return { budgets, people }
}

function usd(n: number): string {
  return n.toFixed(2)
}

export function cardsToCsv(
  cards: CostCentreCard[],
  meta: { month: string; asOfDate: string | null },
): string {
  // why(invariant): the column is there only when an amount lacks a price, so the file is otherwise the one people already import.
  const flagged = cards.some((c) => c.chargeIncomplete)
  const chargeState = (c: CostCentreCard): string => (!c.chargeIncomplete ? 'complete' : c.chargeUsd === null ? UNKNOWN_CHARGE : 'at least')
  const floors = cards.some((c) => c.burnIncomplete)
  const burnState = (c: CostCentreCard): string => (!c.burnIncomplete ? 'complete' : c.burnUsd === 0 ? UNKNOWN_CHARGE : 'at least')
  const lines = [
    csvMetaLine(
      `# tokenscope business-units · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'}`
    ),
    `cost_centre,region,burn_usd,charge_usd,allocation_usd,utilisation_pct,exhaustion_date,projected_month_end_usd${flagged ? ',charge_state' : ''}${floors ? ',burn_state' : ''}`,
    ...cards.map((c) =>
      [
        csvEscape(c.displayName),
        csvEscape(c.regionCode),
        usd(c.burnUsd),
        chargeCsv(c.chargeUsd),
        usd(c.allocationUsd),
        c.utilisation != null ? (c.utilisation * 100).toFixed(1) : 'n/a',
        c.exhaustionDate ?? 'n/a',
        c.forecast ? usd(c.forecast.projectedUsd) : 'n/a',
        ...(flagged ? [chargeState(c)] : []),
        ...(floors ? [burnState(c)] : []),
      ].join(','),
    ),
  ]
  return lines.join('\n') + '\n'
}

export function overSoftCapToCsv(
  data: OverSoftCap,
  meta: {
    month: string
    ccLabel: string
  },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope business-unit over-base-allowance · bu=${meta.ccLabel} · month=${meta.month}` +
      ` · soft_cap_usd=${usd(data.softCapUsd)} · roster=${data.rosterCount}` +
      ` · roster_usd=${usd(data.rosterUsd)}` +
      ` · within_allowance=${data.withinAllowance.teammates}` +
      ` · within_allowance_unallocated_usd=${usd(data.withinAllowance.unallocatedUsd)}`
    ),
    'teammate,unallocated_usd,cap_multiple,tagged_rate_pct,projects,group',
    ...data.over.map((r) =>
      [
        csvEscape(r.teammate),
        usd(r.unallocatedUsd),
        r.capMultiple != null ? r.capMultiple.toFixed(1) : 'n/a',
        (r.taggedRate * 100).toFixed(1),
        String(r.projects),
        csvEscape(r.group),
      ].join(','),
    ),
  ]
  return lines.join('\n') + '\n'
}

export function driversToCsv(
  rows: DriverRow[],
  meta: { month: string; asOfDate: string | null; axis: string; ccLabel: string },
): string {
  const lines = [
    csvMetaLine(
      `# tokenscope business-unit drivers · bu=${meta.ccLabel} · axis=${meta.axis} · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'}`
    ),
    `driver,spend_usd,share_pct,spend_class,otel_emitted_usd,api_reconciled_usd,provider_usage_usd,surface_mix,${DRIVER_PROJECT_CSV_COLUMNS}`,
    ...rows.map(
      (r) =>
        `${csvEscape(driverCsvLabel(r))},${usd(r.usd)},${(r.sharePct * 100).toFixed(1)},${csvEscape(r.spendClass)},` +
        `${driverProvenanceCsvCells(r).join(',')},${csvEscape(driverSurfaceMixCsvCell(r))},${driverProjectCsvCells(r)}`,
    ),
  ]
  return lines.join('\n') + '\n'
}

const ccUsageClamp = (ccId: string): UsageScope =>
  clampedUsage(ccLensClamp(ccId, 'u'), ccRollupHalves(ccId, 'v_usage_rollup_current', 'stamped_cost_owning_unit_id'))

export function ccLensClamp(ccId: string, alias: 'u' | null): SQL {
  const c = (col: string) => sql.raw(alias ? `${alias}.${col}` : col)
  return sql`(
    (${c('usage_provenance')} <> 'provider-usage' AND ${c('stamped_cost_owning_unit_id')} = ${ccId}::uuid)
    OR (${c('usage_provenance')} = 'provider-usage' AND ${c('teammate_id')} = ANY(ARRAY(
          SELECT pt.id FROM teammate pt
          JOIN v_org_unit_cost_owner pc ON pc.org_unit_id = pt.org_unit_id
          WHERE pc.cost_owning_unit_id = ${ccId}::uuid)))
  )`
}

const ccUsageClampUnaliased = (ccId: string): UsageScope =>
  clampedUsage(ccLensClamp(ccId, null), ccRollupHalves(ccId, 'v_usage_rollup_current', 'stamped_cost_owning_unit_id'))

export async function fetchCostCentreKpis(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  opts: { copilotChargeback: boolean; momMonthRange?: MonthRangeUtc | null; now?: Date },
): Promise<ReportKpiCore> {
  return fetchKpiCore(
    tx,
    {
      usage: ccUsageClampUnaliased(ccId),
      finance: clampedFinance(sql`cost_owning_unit_id = ${ccId}::uuid`),
      monthFloorKey: null,
    },
    window,
    opts,
  )
}

export async function fetchCostCentrePerPerson(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  opts: { momMonthRange?: MonthRangeUtc | null; asOfDate?: string | null } = {},
): Promise<PerPersonKpi> {
  return fetchPerPerson(tx, ccUsageClampUnaliased(ccId), window, opts)
}

export async function fetchCostCentreDailyMetrics(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  clock: ServerClock,
): Promise<DailyMetric[]> {
  return fetchDailyMetrics(tx, ccUsageClamp(ccId), window, clock)
}

export async function fetchCostCentreChargebackTrend(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  clock: ServerClock,
): Promise<ChargeDailyPoint[]> {
  return fetchChargebackTrend(tx, clampedFinance(sql`cost_owning_unit_id = ${ccId}::uuid`), window, clock)
}

export async function fetchCostCentreUsageBudgetCoverage(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
  scopeLabel: string | null,
): Promise<UsageBudgetCoverage> {
  // why(invariant): untagged client-emitted and API-reconciled usage carry no Business Unit (current-org-lens rule 3), so the tile says so instead of a $0 that reads as none.
  return { ...(await fetchUsageBudgetCoverage(tx, ccUsageClamp(ccId), window, scopeLabel)), untaggedOutsideScope: true }
}


export async function fetchCostCentreSpendTrend(
  tx: Tx,
  ccId: string,
  range: UsageWindow,
): Promise<{ series: TrendPoint[]; windowDays: number }> {
  return fetchSpendTrend(tx, ccUsageClamp(ccId), range)
}

export async function fetchCostCentreActiveTrend(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<ActiveTrendPoint[]> {
  return fetchActiveTrend(tx, ccUsageClamp(ccId), window)
}

export async function fetchCostCentreUsageWeeklyLanes(
  tx: Tx,
  ccId: string,
  window: UsageWindow,
): Promise<UsageSurfaceWeeklyCell[]> {
  return fetchUsageWeeklyLanes(tx, ccUsageClampUnaliased(ccId), window)
}

// why(security): the Business Unit's own clamp and window, so spend grouped by manager or job function is exactly the by-person table's spend (issue 710).
export function ccReportingLineSource(ccId: string, window: UsageWindow): SQL {
  return sql`
    SELECT u.teammate_id AS tid, COALESCE(SUM(u.cost_usd), 0) AS usd, TRUE AS priced, 0 AS unpriced
    FROM ${ccRollupFrom(ccId)}
    WHERE ${ccRollupClamp(ccId)} AND ${rollupDays(window)}
    GROUP BY u.teammate_id`
}
