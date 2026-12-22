import { sql, type SQL } from 'drizzle-orm'
import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { monthKeyUtc } from '../utils/period'
import {
  VENDOR_LANES,
  VENDOR_LABELS,
  chargeToVendor,
  laneListSql,
  type Vendor,
} from '../../shared/usage/vendor'
import {
  GITHUB_ALL_CHARGEBACK_LANES,
  GITHUB_CHARGEABLE_LANES,
  GITHUB_FIREWALL_EXCLUSIONS,
  GITHUB_USAGE_VIEW_TOOLS,
} from '../../shared/usage/github-surface'
import type { UsageWindow } from './params'
import {
  TEAMMATE_DRILL_FACTS_AGG,
  teammateDrillFacts,
  teammateDrillDims,
} from './teammate-drill-facts'
import type { DriverRow, PeoplePageMeta, SpendClass } from '../../shared/reports/types'
import { fetchPeoplePage, PEOPLE_FIRST_PAGE, type PeoplePageRequest } from './engine/people-page'
import { UNALLOCATED_KEY, UNALLOCATED_LABEL } from '../../shared/reports/unallocated'
import { unitUsageTotal } from '../usage/usage-unit-daily'
import { M365_COPILOT_TOOL, m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { m365Aggregates, m365DisclosureOf, type M365AggregateRow, rollupLive } from '../usage/m365-lane'
import { CHARGED_FUNDING_CLASSES } from '../m365/runout'
import { companyChargeback } from '../m365/company'
import { livePrices } from '../m365/prices'
import { connectedTenant } from '../m365/tenant'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const GITHUB_LANE_SET: ReadonlySet<string> = new Set(GITHUB_FIREWALL_EXCLUSIONS)
const GITHUB_CHARGEABLE_LANE_SET: ReadonlySet<string> = new Set(GITHUB_CHARGEABLE_LANES)

export const HOMING_NOTE =
  "Chargeback rows are homed to the current org structure: each person's charge is grouped by where they sit now. A reported month's own figures are finance's export."

export function lastCompleteMonth(now: Date): string {
  return monthKeyUtc(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)))
}

function monthStartDate(range: UsageWindow): string {
  return range.startIso.slice(0, 10)
}
function nextMonthDate(range: UsageWindow): string {
  return range.endIso.slice(0, 10)
}

export interface FinanceBillProvider {
  provider: string
  billUsd: number
  unsettled: boolean
}

export interface FinanceBillCheck {
  chargebackUsd: number
  billUsd: number
  deltaUsd: number
  matched: boolean
  unsettled: boolean
  copilotChargebackUsd: number
  copilotLanes: FinanceCouLane[]
  anthropicLanes: FinanceCouLane[]
  providers: FinanceBillProvider[]
  microsoft?: FinanceMicrosoftRow
}

export interface FinanceMicrosoftRow {
  countedCredits: number
  countedUsd: number | null
  countedIncomplete: string | null
  fundingUsd: number | null
  fundingIncomplete: string[]
  gapUsd: number | null
  fundingCaughtUp: boolean | null
  chargedUsd: 0
}

export async function fetchFinanceMicrosoft(tx: Tx, start: string, end: string): Promise<FinanceMicrosoftRow | undefined> {
  const [row] = [
    ...(await tx.execute<{ usd: string } & M365AggregateRow>(sql`
      SELECT COALESCE(SUM(u.cost_usd), 0)::text AS usd, ${m365Aggregates(sql`u.day`)}
        FROM ${rollupLive} u
       WHERE u.tool = ${M365_COPILOT_TOOL}
         AND u.day >= ${start}::date AND u.day < ${end}::date`)),
  ]
  const d = m365DisclosureOf(row)
  const funding = [
    ...(await tx.execute<{ funding_class: string; credits: string }>(sql`
      SELECT funding_class, credits::text AS credits FROM m365_funding_month WHERE month = ${start}::date`)),
  ].map((f) => ({
    fundingClass: f.funding_class,
    credits: Number(f.credits),
    charged: (CHARGED_FUNDING_CLASSES as readonly string[]).includes(f.funding_class),
  }))
  if (!d && funding.length === 0) return undefined
  const line = companyChargeback(funding, await livePrices(tx), start.slice(0, 7))
  const countedUsd = !d ? 0 : d.unpricedMonths.length > 0 ? null : Number(row!.usd)
  const fundingUsd = line.usd
  return {
    countedCredits: d?.credits ?? 0,
    countedUsd,
    countedIncomplete: m365IncompleteNote(d?.unpricedMonths),
    fundingUsd,
    fundingIncomplete: line.incomplete,
    gapUsd: countedUsd !== null && fundingUsd !== null ? Math.max(0, fundingUsd - countedUsd) : null,
    fundingCaughtUp: countedUsd !== null && fundingUsd !== null ? fundingUsd >= countedUsd : null,
    chargedUsd: 0,
  }
}

// why(rbac): the bill reconciliation is deliberately global, never region-filtered, since the whole bill must match the whole chargeback.
export async function fetchFinanceBillCheck(
  tx: Tx,
  range: UsageWindow,
  opts: { microsoft?: boolean } = {},
): Promise<FinanceBillCheck> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)

  const [cb] = [
    ...(await tx.execute<{ total: string; copilot: string; m365_on: boolean }>(sql`
      SELECT COALESCE(SUM(charge_usd), 0)::text AS total,
             COALESCE(SUM(charge_usd) FILTER (WHERE tool IN (${laneListSql(GITHUB_ALL_CHARGEBACK_LANES)})), 0)::text AS copilot,
             public.m365_usage_visible() AS m365_on
      FROM v_finance_chargeback_month
      WHERE period_month >= ${start}::date AND period_month < ${end}::date`)),
  ]

  const laneRows = await tx.execute<{ tool: string; usd: string }>(sql`
    SELECT tool, COALESCE(SUM(charge_usd), 0)::text AS usd
    FROM v_finance_chargeback_month
    WHERE tool IN (${laneListSql(GITHUB_ALL_CHARGEBACK_LANES)})
      AND period_month >= ${start}::date AND period_month < ${end}::date
    GROUP BY tool`)
  const usdByLane = new Map([...laneRows].map((r) => [r.tool, Number(r.usd)]))
  const copilotLanes: FinanceCouLane[] = GITHUB_ALL_CHARGEBACK_LANES.map((lane) => ({
    lane,
    label: VENDOR_LABELS[lane],
    usd: usdByLane.get(lane) ?? 0,
  }))

  const anthropicLaneRows = await tx.execute<{ tool: string | null; usd: string }>(sql`
    SELECT tool, COALESCE(SUM(charge_usd), 0)::text AS usd
    FROM v_finance_chargeback_month
    WHERE (tool NOT IN (${laneListSql(GITHUB_FIREWALL_EXCLUSIONS)}) OR tool IS NULL)
      AND period_month >= ${start}::date AND period_month < ${end}::date
    GROUP BY tool`)
  const anthropicByLane = new Map<Vendor, number>()
  for (const r of anthropicLaneRows) {
    const lane = chargeToVendor(r.tool)
    anthropicByLane.set(lane, (anthropicByLane.get(lane) ?? 0) + Number(r.usd))
  }
  const anthropicLanes: FinanceCouLane[] = VENDOR_LANES.filter(
    (lane) => (anthropicByLane.get(lane) ?? 0) !== 0,
  ).map((lane) => ({ lane, label: VENDOR_LABELS[lane], usd: anthropicByLane.get(lane) ?? 0 }))

  const billRows = await tx.execute<{ provider: string; bill: string; unsettled: boolean }>(sql`
    SELECT provider, COALESCE(SUM(bill_usd), 0)::text AS bill, bool_or(unsettled) AS unsettled
    FROM v_finance_bill_totals_month
    WHERE period_month >= ${start}::date AND period_month < ${end}::date
    GROUP BY provider
    ORDER BY provider`)

  const providers: FinanceBillProvider[] = [...billRows].map((r) => ({
    provider: r.provider,
    billUsd: Number(r.bill),
    unsettled: Boolean(r.unsettled),
  }))
  const microsoft = opts.microsoft !== false && cb?.m365_on && (await connectedTenant(tx)) !== null ? await fetchFinanceMicrosoft(tx, start, end) : undefined
  const chargebackUsd = Number(cb?.total ?? 0)
  const copilotChargebackUsd = Number(cb?.copilot ?? 0)
  const billUsd = providers.reduce((a, p) => a + p.billUsd, 0)
  const deltaUsd = chargebackUsd - billUsd
  const unsettled = providers.some((p) => p.unsettled)
  return {
    chargebackUsd,
    billUsd,
    deltaUsd,
    matched: Math.abs(deltaUsd) < 0.005 && !unsettled,
    unsettled,
    copilotChargebackUsd,
    copilotLanes,
    anthropicLanes,
    providers,
    ...(microsoft ? { microsoft } : {}),
  }
}

export interface FinanceCouLane {
  lane: Vendor
  label: string
  usd: number
}

export interface FinanceCouRow {
  couId: string | null
  code: string | null
  displayName: string
  regionCode: string | null
  anthropicUsd: number
  copilotUsd: number
  copilotPending: boolean
  chargeableUsd: number
  lanes: FinanceCouLane[]
}

export type FinanceChargeRow = {
  cou_id: string | null
  code: string | null
  display_name: string | null
  region_code: string | null
  tool: string | null
  charge: string
}

export async function fetchFinanceCous(
  tx: Tx,
  range: UsageWindow,
  opts: { copilotChargeback: boolean; region?: string | null },
): Promise<FinanceCouRow[]> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)
  const region = opts.region ?? null
  const rows = await tx.execute<FinanceChargeRow>(sql`
    SELECT c.cost_owning_unit_id::text AS cou_id, ou.code, ou.display_name, r.code AS region_code,
           c.tool AS tool,
           COALESCE(SUM(c.charge_usd), 0)::text AS charge
    FROM v_finance_chargeback_month c
    LEFT JOIN org_unit ou ON ou.id = c.cost_owning_unit_id
    LEFT JOIN region r ON r.id = c.region_id
    WHERE c.period_month >= ${start}::date AND c.period_month < ${end}::date
      AND (${region}::uuid IS NULL OR c.region_id = ${region}::uuid)
    GROUP BY c.cost_owning_unit_id, ou.code, ou.display_name, r.code, c.tool`)
  return couRowsFromCharges([...rows], opts.copilotChargeback)
}

// why(invariant): the stored month record and the live read both go through this one aggregation, so a "changed since recorded" difference is never an artefact of two code paths.
export function couRowsFromCharges(rows: FinanceChargeRow[], copilotChargeback: boolean): FinanceCouRow[] {
  interface Agg {
    couId: string | null
    code: string | null
    displayName: string
    regionCode: string | null
    byLane: Map<Vendor, number>
  }
  const byCou = new Map<string, Agg>()
  for (const r of rows) {
    const key = r.cou_id ?? ''
    const agg =
      byCou.get(key) ??
      ({
        couId: r.cou_id,
        code: r.code,
        displayName: r.display_name ?? UNALLOCATED_LABEL,
        regionCode: r.region_code,
        byLane: new Map<Vendor, number>(),
      } satisfies Agg)
    const lane = chargeToVendor(r.tool)
    agg.byLane.set(lane, (agg.byLane.get(lane) ?? 0) + Number(r.charge))
    byCou.set(key, agg)
  }

  return [...byCou.values()]
    .map((agg) => {
      let copilotUsd = 0
      let copilotChargeableUsd = 0
      let anthropicUsd = 0
      for (const [lane, usd] of agg.byLane) {
        if (GITHUB_LANE_SET.has(lane)) {
          copilotUsd += usd
          if (GITHUB_CHARGEABLE_LANE_SET.has(lane)) copilotChargeableUsd += usd
        } else {
          anthropicUsd += usd
        }
      }
      const lanes: FinanceCouLane[] = VENDOR_LANES.filter(
        (lane) => (agg.byLane.get(lane) ?? 0) !== 0,
      ).map((lane) => ({ lane, label: VENDOR_LABELS[lane], usd: agg.byLane.get(lane) ?? 0 }))
      return {
        couId: agg.couId,
        code: agg.code,
        displayName: agg.displayName,
        regionCode: agg.regionCode,
        anthropicUsd,
        copilotUsd,
        copilotPending: !copilotChargeback,
        chargeableUsd: anthropicUsd + (copilotChargeback ? copilotChargeableUsd : 0),
        lanes,
      }
    })
    .sort((a, b) => b.anthropicUsd + b.copilotUsd - (a.anthropicUsd + a.copilotUsd))
}

export interface FinanceExemptGap {
  indicativeUsageUsd: number
  chargebackUsd: number
  gapUsd: number
  copilotChargebackUsd: number
}

export async function fetchFinanceExemptGap(
  tx: Tx,
  range: UsageWindow,
  opts: { region?: string | null } = {},
): Promise<FinanceExemptGap> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)
  const region = opts.region ?? null

  const [usage] = [
    ...(await tx.execute<{ usd: string }>(
      unitUsageTotal(region, { from: range.startIso.slice(0, 10), to: range.endIso.slice(0, 10) }),
    )),
  ]
  const [cb] = [
    ...(await tx.execute<{ total: string; copilot: string }>(sql`
      SELECT COALESCE(SUM(charge_usd), 0)::text AS total,
             COALESCE(SUM(charge_usd) FILTER (WHERE tool IN (${laneListSql(GITHUB_ALL_CHARGEBACK_LANES)})), 0)::text AS copilot
      FROM v_finance_chargeback_month
      WHERE period_month >= ${start}::date AND period_month < ${end}::date
        AND (${region}::uuid IS NULL OR region_id = ${region}::uuid)`)),
  ]
  const indicativeUsageUsd = Number(usage?.usd ?? 0)
  const chargebackUsd = Number(cb?.total ?? 0)
  const copilotChargebackUsd = Number(cb?.copilot ?? 0)
  return {
    indicativeUsageUsd,
    chargebackUsd,
    gapUsd: indicativeUsageUsd - chargebackUsd,
    copilotChargebackUsd,
  }
}

export interface FinanceCouRef {
  id: string
  code: string
  displayName: string
  regionId: string | null
  regionCode: string | null
}

// why(security): a missing or non-cost-owning id is a 404, never a 500 or an empty result.
export async function resolveFinanceCou(tx: Tx, couId: string): Promise<FinanceCouRef> {
  const rows = await tx.execute<{
    id: string
    code: string
    display_name: string
    region_id: string | null
    region_code: string | null
  }>(sql`
    SELECT ou.id::text AS id, ou.code, ou.display_name,
           ou.region_id::text AS region_id, r.code AS region_code
    FROM org_unit ou LEFT JOIN region r ON r.id = ou.region_id
    WHERE ou.id = ${couId}::uuid AND ou.is_cost_owning_unit = TRUE AND ou.retired_at IS NULL
    LIMIT 1`)
  const cou = [...rows][0]
  if (!cou) throw createError({ statusCode: 404, statusMessage: 'Business Unit not found' })
  return {
    id: cou.id,
    code: cou.code,
    displayName: cou.display_name,
    regionId: cou.region_id,
    regionCode: cou.region_code,
  }
}

export interface AnthropicCharge {
  teammateId: string
  label: string
  chargeUsd: number
  lanes: FinanceCouLane[]
}

export async function fetchAnthropicCharges(
  tx: Tx,
  couId: string,
  range: UsageWindow,
  people: PeoplePageRequest = { limit: PEOPLE_FIRST_PAGE, after: null, q: null },
): Promise<{ charges: AnthropicCharge[]; totalUsd: number; people: PeoplePageMeta }> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)
  const where: SQL = sql`b.cost_owning_unit_id = ${couId}::uuid
      AND (b.tool NOT IN (${laneListSql(GITHUB_FIREWALL_EXCLUSIONS)}) OR b.tool IS NULL)
      AND b.period_date >= ${start}::date AND b.period_date < ${end}::date`

  const page = await fetchPeoplePage(
    tx,
    sql`
      SELECT b.teammate_id::text AS key, COALESCE(t.display_name, t.email) AS label,
             concat_ws(' ', t.display_name, t.email) AS search,
             COALESCE(SUM(b.bill_usd), 0) AS usd
      FROM v_finance_bill_chargeback b JOIN teammate t ON t.id = b.teammate_id
      WHERE ${where}
      GROUP BY b.teammate_id, t.display_name, t.email`,
    people,
  )
  const keys = page.rows.map((r) => r.key)
  const laneRows = keys.length
    ? await tx.execute<{ teammate_id: string; tool: string | null; value: string }>(sql`
        SELECT b.teammate_id::text AS teammate_id, b.tool AS tool,
               COALESCE(SUM(b.bill_usd), 0)::text AS value
        FROM v_finance_bill_chargeback b
        WHERE ${where} AND b.teammate_id = ANY(${sql.param(keys)}::uuid[])
        GROUP BY b.teammate_id, b.tool`)
    : []
  const byTeammate = new Map<string, Map<Vendor, number>>()
  for (const r of laneRows) {
    const lanes = byTeammate.get(r.teammate_id) ?? new Map<Vendor, number>()
    const lane = chargeToVendor(r.tool)
    lanes.set(lane, (lanes.get(lane) ?? 0) + Number(r.value))
    byTeammate.set(r.teammate_id, lanes)
  }

  const charges: AnthropicCharge[] = page.rows.map((p) => {
    const byLane = byTeammate.get(p.key) ?? new Map<Vendor, number>()
    let chargeUsd = 0
    for (const usd of byLane.values()) chargeUsd += usd
    const lanes: FinanceCouLane[] = VENDOR_LANES.filter((lane) => (byLane.get(lane) ?? 0) !== 0).map((lane) => ({
      lane,
      label: VENDOR_LABELS[lane],
      usd: byLane.get(lane) ?? 0,
    }))
    return { teammateId: p.key, label: p.label ?? 'Unknown', chargeUsd, lanes }
  })
  return { charges, totalUsd: page.meta.totalUsd, people: page.meta }
}

export interface CopilotPooledLine {
  orgId: string | null
  label: string
  licenseUsd: number
  overageUsd: number
  unclassifiedUsd: number
  netUsd: number
  unsettled: boolean
}

export interface CopilotPoolUtilisation {
  usageGrossUsd: number
  poolUsd: number
  utilisation: number | null
  unclassifiedNetUsd: number
}

export async function fetchCopilotPool(
  tx: Tx,
  couId: string,
  range: UsageWindow,
): Promise<{
  lines: CopilotPooledLine[]
  utilisation: CopilotPoolUtilisation
  licenseNetUsd: number
  overageNetUsd: number
  unclassifiedNetUsd: number
  seats: number
  poolUsd: number
  unsettled: boolean
}> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)
  const rows = await tx.execute<{
    org_id: string | null
    label: string | null
    license: string | null
    overage: string | null
    unclassified: string | null
    included: string | null
    usage_gross: string | null
    seats: string | null
    unsettled: boolean
  }>(sql`
    SELECT b.provider_org_id::text AS org_id,
           COALESCE(po.display_name, po.external_org_id) AS label,
           SUM(b.license_net_usd)::text AS license, SUM(b.overage_net_usd)::text AS overage,
           SUM(b.unclassified_net_usd)::text AS unclassified,
           SUM(b.included_allowance_usd)::text AS included, SUM(b.usage_gross_usd)::text AS usage_gross,
           COALESCE(SUM(b.seats), 0)::text AS seats,
           bool_or(b.license_net_usd IS NULL AND COALESCE(b.usage_gross_usd, 0) > 0) AS unsettled
    FROM copilot_pool_bill b LEFT JOIN provider_org po ON po.id = b.provider_org_id
    WHERE b.cost_owning_unit_id = ${couId}::uuid
      AND b.month >= ${start}::date AND b.month < ${end}::date
    GROUP BY b.provider_org_id, po.display_name, po.external_org_id
    ORDER BY (COALESCE(SUM(b.license_net_usd), 0) + COALESCE(SUM(b.overage_net_usd), 0)) DESC NULLS LAST`)

  const lines: CopilotPooledLine[] = []
  let licenseNetUsd = 0
  let overageNetUsd = 0
  let unclassifiedNetUsd = 0
  let seats = 0
  let poolUsd = 0
  let usageGrossUsd = 0
  let unsettled = false
  for (const r of rows) {
    const license = r.license == null ? 0 : Number(r.license)
    const overage = r.overage == null ? 0 : Number(r.overage)
    const unclassified = r.unclassified == null ? 0 : Number(r.unclassified)
    const included = r.included == null ? 0 : Number(r.included)
    const usageGross = r.usage_gross == null ? 0 : Number(r.usage_gross)
    const lineUnsettled = Boolean(r.unsettled)
    if (lineUnsettled) unsettled = true
    licenseNetUsd += license
    overageNetUsd += overage
    unclassifiedNetUsd += unclassified
    poolUsd += included
    usageGrossUsd += usageGross
    seats += Number(r.seats ?? 0)
    lines.push({
      orgId: r.org_id,
      label: r.label ?? (r.org_id ? 'Unknown org' : 'Enterprise residual (no org)'),
      licenseUsd: license,
      overageUsd: overage,
      unclassifiedUsd: unclassified,
      netUsd: license + overage,
      unsettled: lineUnsettled,
    })
  }
  return {
    lines,
    utilisation: {
      usageGrossUsd,
      poolUsd,
      utilisation: poolUsd > 0 ? usageGrossUsd / poolUsd : null,
      unclassifiedNetUsd,
    },
    licenseNetUsd,
    overageNetUsd,
    unclassifiedNetUsd,
    seats,
    poolUsd,
    unsettled,
  }
}

export async function fetchFinanceProjectOverlay(
  tx: Tx,
  couId: string,
  range: UsageWindow,
  headlineUsd: number,
): Promise<DriverRow[]> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)
  const rows = await tx.execute<{
    key: string | null
    label: string | null
    wbs_code: string | null
    ptype: string | null
    value: string
  }>(sql`
    SELECT o.project_id::text AS key, COALESCE(p.display_name, p.code) AS label,
           NULLIF(btrim(p.wbs_code), '') AS wbs_code, p.type AS ptype,
           COALESCE(SUM(o.charge_usd), 0)::text AS value
    FROM v_finance_project_overlay o LEFT JOIN project p ON p.id = o.project_id
    WHERE o.cost_owning_unit_id = ${couId}::uuid
      AND o.period_date >= ${start}::date AND o.period_date < ${end}::date
    GROUP BY o.project_id, p.display_name, p.code, p.wbs_code, p.type
    ORDER BY SUM(o.charge_usd) DESC NULLS LAST`)
  return [...rows].map((r) => {
    const usd = Number(r.value)
    return {
      key: r.key ?? '__untagged',
      label: r.label ?? 'Untagged',
      usd,
      sharePct: headlineUsd > 0 ? usd / headlineUsd : 0,
      spendClass: 'indicative' as SpendClass,
      ...(r.key ? { dims: { wbs_code: r.wbs_code, project_type: r.ptype } } : {}),
    }
  })
}

export interface OverageDrivers {
  overageNetUsd: number
  perSeatShareUsd: number
  rows: DriverRow[]
  people: PeoplePageMeta
}

export async function fetchOverageDrivers(
  tx: Tx,
  couId: string,
  range: UsageWindow,
  opts: { overageNetUsd: number; poolUsd: number; seats: number },
  people: PeoplePageRequest = { limit: PEOPLE_FIRST_PAGE, after: null, q: null },
): Promise<OverageDrivers> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)
  const perSeatShareUsd = opts.seats > 0 ? opts.poolUsd / opts.seats : 0

  const share = sql`${perSeatShareUsd}::numeric`
  const overage = sql`${opts.overageNetUsd}::numeric`
  const page = await fetchPeoplePage(
    tx,
    sql`
      WITH used AS (
        SELECT ud.teammate_id, COALESCE(t.display_name, t.email) AS label,
               concat_ws(' ', t.display_name, t.email) AS search,
               COALESCE(SUM(ud.usage_usd), 0) AS usage,
               ${TEAMMATE_DRILL_FACTS_AGG}
        FROM v_teammate_usage_daily ud JOIN teammate t ON t.id = ud.teammate_id
        JOIN v_org_unit_cost_owner cc ON cc.org_unit_id = t.org_unit_id
        WHERE ud.tool IN (${laneListSql(GITHUB_USAGE_VIEW_TOOLS)}) AND cc.cost_owning_unit_id = ${couId}::uuid
          AND ud.day >= ${start}::date AND ud.day < ${end}::date
        GROUP BY ud.teammate_id, t.display_name, t.email
      ),
      weighed AS (
        SELECT u.*, GREATEST(0, u.usage - ${share}) AS excess FROM used u
      ),
      sums AS (
        SELECT COALESCE(SUM(excess), 0) AS total_excess, COALESCE(SUM(usage), 0) AS total_usage FROM weighed
      )
      SELECT * FROM (
        SELECT w.teammate_id::text AS key, w.label, w.search,
               ROUND(CASE WHEN s.total_excess > 0 THEN w.excess / s.total_excess * ${overage}
                          WHEN s.total_usage > 0 THEN w.usage / s.total_usage * ${overage}
                          ELSE 0 END, 10) AS usd,
               w.usage, w.excess, w.drill_is_active, w.drill_is_provisional
        FROM weighed w CROSS JOIN sums s
      ) x WHERE usd > 0`,
    people,
    { carryRow: true },
  )

  const driverRows: DriverRow[] = page.rows.map((p) => {
    const d = (p.detail ?? {}) as {
      usage?: number | string
      excess?: number | string
      drill_is_active?: boolean | null
      drill_is_provisional?: boolean | null
    }
    const shareUsd = Number(p.usd)
    return {
      key: p.key,
      label: p.label ?? 'Unknown',
      usd: shareUsd,
      sharePct: opts.overageNetUsd > 0 ? shareUsd / opts.overageNetUsd : 0,
      spendClass: 'indicative' as SpendClass,
      dims: {
        usageUsd: Number(d.usage ?? 0).toFixed(6),
        excessUsd: Number(d.excess ?? 0).toFixed(6),
        ...teammateDrillDims(
          teammateDrillFacts({
            drill_is_active: d.drill_is_active ?? null,
            drill_is_provisional: d.drill_is_provisional ?? null,
          }),
        ),
      },
    }
  })

  if (opts.overageNetUsd > 0 && page.meta.total === 0 && !people.q) {
    driverRows.push({
      key: UNALLOCATED_KEY,
      label: `${UNALLOCATED_LABEL} overage — no attributable usage`,
      usd: opts.overageNetUsd,
      sharePct: 1,
      spendClass: 'indicative' as SpendClass,
      indicativeReason: 'no-attributable-usage',
      dims: { usageUsd: '0.000000', excessUsd: '0.000000' },
    })
  }

  return { overageNetUsd: opts.overageNetUsd, perSeatShareUsd, rows: driverRows, people: page.meta }
}

function usd(n: number): string {
  return n.toFixed(2)
}

export async function fetchUnitFinanceCodes(tx: Tx, couIds: ReadonlyArray<string | null>): Promise<Map<string, string>> {
  const ids = couIds.filter((i): i is string => i !== null)
  if (ids.length === 0) return new Map()
  const rows = await tx.execute<{ id: string; finance_code: string }>(sql`
    SELECT id::text AS id, finance_code FROM org_unit
    WHERE id = ANY(${sql.param(ids)}::uuid[]) AND finance_code IS NOT NULL`)
  return new Map([...rows].map((r) => [r.id, r.finance_code]))
}

export function financeLedgerToCsv(
  cous: FinanceCouRow[],
  meta: {
    month: string
    asOfDate: string | null
    anthropicState: string
    githubState: string
    check: FinanceBillCheck
    financeCodes?: ReadonlyMap<string, string>
  },
): string {
  const lines: string[] = [
    csvMetaLine(`# tokenscope finance ledger · month=${meta.month} · as_of=${meta.asOfDate ?? 'n/a'} · reconciliation=${meta.check.matched ? 'matched' : 'UNSETTLED'} · chargeback=${usd(meta.check.chargebackUsd)} · bill=${usd(meta.check.billUsd)}`),
    'cost_centre,region,provider,month,charge_usd,chargeback_pending,settling_state,lane,finance_code',
  ]
  for (const c of cous) {
    const region = c.regionCode ?? ''
    const financeCode = csvEscape((c.couId ? meta.financeCodes?.get(c.couId) : undefined) ?? '')
    if (c.anthropicUsd !== 0) {
      lines.push(
        [csvEscape(c.displayName), csvEscape(region), 'anthropic', meta.month, usd(c.anthropicUsd), 'false', meta.anthropicState, '', financeCode].join(','),
      )
    }
    for (const laneId of GITHUB_ALL_CHARGEBACK_LANES) {
      const lane = c.lanes.find((l) => l.lane === laneId)
      if (!lane || lane.usd === 0) continue
      const pending = !GITHUB_CHARGEABLE_LANE_SET.has(laneId) ? true : c.copilotPending
      lines.push(
        [csvEscape(c.displayName), csvEscape(region), 'github', meta.month, usd(lane.usd), String(pending), meta.githubState, laneId, financeCode].join(','),
      )
    }
  }
  return lines.join('\n') + '\n'
}
