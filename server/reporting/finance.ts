import { sql } from 'drizzle-orm'
import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { monthKeyUtc } from '../utils/period'
import {
  VENDOR_LANES,
  VENDOR_LABELS,
  chargeToVendor,
  vendorProvider,
  laneListSql,
  type Vendor,
} from '../../shared/usage/vendor'
import {
  GITHUB_ALL_CHARGEBACK_LANES,
  GITHUB_CHARGEABLE_LANES,
  GITHUB_USAGE_VIEW_TOOLS,
} from '../../shared/usage/github-surface'
import { OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'
import { OPENAI_LANE } from '../../shared/usage/openai-surface'
import type { UsageWindow } from './params'
import { billRowsSql, spendBilled } from '../usage/spend/billed'
import { openaiUnreadSql } from '../usage/spend/openai-unread'
import { addCharges, chargeCsv, chargeGap, chargeOf, incompleteFlag, knownCharge, UNKNOWN_CHARGE, type Charge } from '../usage/spend/charge'
import type { ChargeGap } from '../../shared/usage/charge-gap'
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

export interface FinanceBillLane extends FinanceCouLane {
  usd: number
}

export interface FinanceBillCheck {
  chargebackUsd: number
  billUsd: number
  deltaUsd: number
  matched: boolean
  unsettled: boolean
  copilotChargebackUsd: number
  copilotLanes: FinanceBillLane[]
  anthropicLanes: FinanceBillLane[]
  providers: FinanceBillProvider[]
  microsoft?: FinanceMicrosoftRow
  openai?: FinanceOpenAiBill
}

// why(provider): what TokenScope reads from OpenAI is priced usage and not its invoice, so it is outside the check on both sides. null is unknown (OpenAI gave no price), and a figure that is not complete is a lower bound or a part.
export interface FinanceOpenAiBill {
  readUsd: number | null
  readComplete: boolean
  chargedUsd: number | null
  chargedComplete: boolean
  // why(provider): the days of the window OpenAI's bill was not read in full for, there only when there are any; both amounts are then at least.
  unreadDays?: string[]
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
  // why(invariant): today is the server's day; it decides which days should have been read by now.
  opts: { microsoft?: boolean; today: string },
): Promise<FinanceBillCheck> {
  const start = monthStartDate(range)
  const end = nextMonthDate(range)

  const month = { from: start, to: end, months: true }
  const charged = billRowsSql({ basis: 'charged', window: month, groupBy: ['provider'] })
  const [cb] = [
    ...(await tx.execute<{
      total: string
      copilot: string
      openai: string | null
      openai_priced: boolean | null
      openai_unpriced: string | null
      openai_unread: { day: string; charged: boolean; gap: boolean }[] | null
      m365_on: boolean
    }>(sql`
      SELECT COALESCE(SUM(c.usd) FILTER (WHERE c.provider <> ${OPENAI_BILL_PROVIDER}), 0)::text AS total,
             COALESCE(SUM(c.usd) FILTER (WHERE c.provider = 'github'), 0)::text AS copilot,
             SUM(c.usd) FILTER (WHERE c.provider = ${OPENAI_BILL_PROVIDER})::text AS openai,
             bool_and(c.priced) FILTER (WHERE c.provider = ${OPENAI_BILL_PROVIDER}) AS openai_priced,
             SUM(c.unpriced) FILTER (WHERE c.provider = ${OPENAI_BILL_PROVIDER})::text AS openai_unpriced,
             (SELECT jsonb_agg(d ORDER BY d.day)
                FROM (SELECT x.day, bool_or(x.charged) AS charged, bool_or(x.workspace_gap) AS gap
                        FROM (${openaiUnreadSql({ from: start, to: end, today: opts.today })}) x GROUP BY x.day) d) AS openai_unread,
             public.m365_usage_visible() AS m365_on
      FROM (${charged}) c`)),
  ]

  const laneRows = await spendBilled(tx, { basis: 'charged', window: month, provider: ['github', 'anthropic'], groupBy: ['provider', 'product'] })
  const usdByLane = new Map(laneRows.filter((r) => r.provider === 'github').map((r) => [r.product, r.usd]))
  const copilotLanes: FinanceBillLane[] = GITHUB_ALL_CHARGEBACK_LANES.map((lane) => ({
    lane,
    label: VENDOR_LABELS[lane],
    usd: usdByLane.get(lane) ?? 0,
  }))

  const anthropicByLane = new Map<Vendor, number>()
  for (const r of laneRows.filter((l) => l.provider === 'anthropic')) {
    const lane = chargeToVendor(r.product ?? null)
    anthropicByLane.set(lane, (anthropicByLane.get(lane) ?? 0) + r.usd)
  }
  const anthropicLanes: FinanceBillLane[] = VENDOR_LANES.filter(
    (lane) => (anthropicByLane.get(lane) ?? 0) !== 0,
  ).map((lane) => ({ lane, label: VENDOR_LABELS[lane], usd: anthropicByLane.get(lane) ?? 0 }))

  const billRows = await spendBilled(tx, { basis: 'billed', window: month, groupBy: ['provider'] })
  const openaiRead = billRows.find((r) => r.provider === OPENAI_BILL_PROVIDER)
  // why(invariant): a month with a read and nothing charged charges 0; one whose known part is 0 and not all of it is unknown.
  const unreadDays = cb?.openai_unread ?? []
  const openaiOf = (usd: string | number | null | undefined, priced: boolean | null | undefined, unpriced: string | number | null | undefined, unread: boolean) =>
    addCharges(chargeOf(usd, priced, unpriced), unread ? { usd: null, complete: false } : undefined)
  const read = openaiOf(openaiRead?.usd, openaiRead?.priced, openaiRead?.unpriced, unreadDays.length > 0)
  const chargedPart = openaiOf(cb?.openai, cb?.openai_priced, cb?.openai_unpriced, unreadDays.some((d) => d.charged))
  // why(provider): a month a workspace should have read and did not has a bill of unknown size; one before the first read has none to show.
  const openai: FinanceOpenAiBill | undefined = !openaiRead && !unreadDays.some((d) => d.gap) ? undefined : {
    readUsd: read.usd,
    readComplete: read.complete,
    chargedUsd: chargedPart.usd,
    chargedComplete: chargedPart.complete,
    ...(unreadDays.length > 0 ? { unreadDays: unreadDays.map((d) => d.day) } : {}),
  }
  const providers: FinanceBillProvider[] = billRows
    .filter((r) => r !== openaiRead)
    .map((r) => ({ provider: r.provider!, billUsd: r.usd, unsettled: !r.complete }))
    .sort((a, b) => a.provider.localeCompare(b.provider))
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
    ...(openai ? { openai } : {}),
  }
}

export interface FinanceCouLane {
  lane: Vendor
  label: string
  usd: number | null
}

export interface FinanceCouRow {
  couId: string | null
  code: string | null
  displayName: string
  regionCode: string | null
  anthropicUsd: number
  copilotUsd: number
  copilotPending: boolean
  // why(invariant): null when nothing in it has a price; openaiComplete false says it is not all of it.
  chargeableUsd: number | null
  lanes: FinanceCouLane[]
  // why(provider): present only while some OpenAI amount is charged in the result, so the rows still add up to Chargeable.
  openaiUsd?: number | null
  openaiComplete?: boolean
  // why(invariant): beside openaiComplete false: the amount can also fall, because it is what is left after people with no price.
  openaiMayFall?: true
}

export type FinanceChargeRow = {
  cou_id: string | null
  code: string | null
  display_name: string | null
  region_code: string | null
  tool: string | null
  charge: string | null
  complete?: boolean
  unpriced?: string | number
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
           c.product AS tool,
           SUM(c.usd)::text AS charge, bool_and(c.priced) AS complete, SUM(c.unpriced)::text AS unpriced
    FROM (${billRowsSql({ basis: 'charged', window: { from: start, to: end, months: true }, scope: { regionId: region }, groupBy: ['unit', 'region', 'product'] })}) c
    LEFT JOIN org_unit ou ON ou.id = c.cost_owning_unit_id
    LEFT JOIN region r ON r.id = c.region_id
    GROUP BY c.cost_owning_unit_id, ou.code, ou.display_name, r.code, c.product`)
  return couRowsFromCharges([...rows], opts.copilotChargeback)
}

// why(invariant): the stored month record and the live read both go through this one aggregation, so a "changed since recorded" difference is never an artefact of two code paths.
export function couRowsFromCharges(rows: FinanceChargeRow[], copilotChargeback: boolean): FinanceCouRow[] {
  interface Agg {
    couId: string | null
    code: string | null
    displayName: string
    regionCode: string | null
    byLane: Map<Vendor, Charge>
  }
  const openaiLane = (lane: Vendor): boolean => vendorProvider(lane) === OPENAI_LANE
  const hasOpenai = rows.some((r) => openaiLane(chargeToVendor(r.tool)))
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
        byLane: new Map<Vendor, Charge>(),
      } satisfies Agg)
    const lane = chargeToVendor(r.tool)
    agg.byLane.set(lane, addCharges(agg.byLane.get(lane), chargeOf(r.charge, r.complete, r.unpriced)))
    byCou.set(key, agg)
  }

  return [...byCou.values()]
    .map((agg) => {
      let copilotUsd = 0
      let copilotChargeableUsd = 0
      let anthropicUsd = 0
      let openai = knownCharge(0)
      for (const [lane, charge] of agg.byLane) {
        const usd = charge.usd ?? 0
        if (openaiLane(lane)) {
          openai = addCharges(openai, charge)
        } else if (vendorProvider(lane) === 'github') {
          copilotUsd += usd
          if (GITHUB_CHARGEABLE_LANE_SET.has(lane)) copilotChargeableUsd += usd
        } else {
          anthropicUsd += usd
        }
      }
      const lanes: FinanceCouLane[] = VENDOR_LANES.filter(
        (lane) => (agg.byLane.get(lane) ?? knownCharge(0)).usd !== 0,
      ).map((lane) => ({ lane, label: VENDOR_LABELS[lane], usd: agg.byLane.get(lane)!.usd }))
      return {
        couId: agg.couId,
        code: agg.code,
        displayName: agg.displayName,
        regionCode: agg.regionCode,
        anthropicUsd,
        copilotUsd,
        copilotPending: !copilotChargeback,
        chargeableUsd: addCharges(knownCharge(anthropicUsd), openai, knownCharge(copilotChargeback ? copilotChargeableUsd : 0)).usd,
        lanes,
        ...(hasOpenai ? { openaiUsd: openai.usd, openaiComplete: openai.complete, ...(chargeGap(openai) === 'may-fall' ? { openaiMayFall: true as const } : {}) } : {}),
      }
    })
    .sort((a, b) => b.anthropicUsd + b.copilotUsd + (b.openaiUsd ?? 0) - (a.anthropicUsd + a.copilotUsd + (a.openaiUsd ?? 0)))
}

export interface FinanceExemptGap {
  indicativeUsageUsd: number
  // why(invariant): null, with the gap, when nothing charged has a price; chargeIncomplete says the charge is only the priced part, so the gap is at most what is shown.
  chargebackUsd: number | null
  gapUsd: number | null
  chargeIncomplete?: ChargeGap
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
    ...(await tx.execute<{ total: string | null; priced: boolean | null; unpriced: string | null; copilot: string }>(sql`
      SELECT SUM(c.usd)::text AS total, bool_and(c.priced) AS priced, SUM(c.unpriced)::text AS unpriced,
             COALESCE(SUM(c.usd) FILTER (WHERE c.provider = 'github'), 0)::text AS copilot
      FROM (${billRowsSql({ basis: 'charged', window: { from: start, to: end, months: true }, scope: { regionId: region }, groupBy: ['provider'] })}) c`)),
  ]
  const indicativeUsageUsd = Number(usage?.usd ?? 0)
  const chargeback = chargeOf(cb?.total, cb?.priced, cb?.unpriced)
  const copilotChargebackUsd = Number(cb?.copilot ?? 0)
  return {
    indicativeUsageUsd,
    chargebackUsd: chargeback.usd,
    gapUsd: chargeback.usd === null ? null : indicativeUsageUsd - chargeback.usd,
    ...incompleteFlag(chargeback),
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
  // why(invariant): the person-billed Anthropic lines of this one Business Unit, one row per person and product.
  const charged = billRowsSql({
    basis: 'charged',
    provider: 'anthropic',
    window: { from: start, to: end },
    scope: { unitIds: [couId] },
    groupBy: ['person', 'product'],
  })

  const page = await fetchPeoplePage(
    tx,
    sql`
      SELECT b.teammate_id::text AS key, COALESCE(t.display_name, t.email) AS label,
             concat_ws(' ', t.display_name, t.email) AS search,
             COALESCE(SUM(b.usd), 0) AS usd
      FROM (${charged}) b JOIN teammate t ON t.id = b.teammate_id
      GROUP BY b.teammate_id, t.display_name, t.email`,
    people,
  )
  const keys = page.rows.map((r) => r.key)
  const laneRows = keys.length
    ? await tx.execute<{ teammate_id: string; tool: string | null; value: string }>(sql`
        SELECT b.teammate_id::text AS teammate_id, b.product AS tool,
               COALESCE(SUM(b.usd), 0)::text AS value
        FROM (${charged}) b
        WHERE b.teammate_id = ANY(${sql.param(keys)}::uuid[])
        GROUP BY b.teammate_id, b.product`)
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

export async function fetchOpenAiUnitCharge(
  tx: Tx,
  couId: string,
  range: UsageWindow,
): Promise<{ chargeUsd: number | null; complete: boolean } | undefined> {
  const [row] = await spendBilled(tx, {
    basis: 'charged',
    provider: OPENAI_BILL_PROVIDER,
    window: { from: monthStartDate(range), to: nextMonthDate(range) },
    scope: { unitIds: [couId] },
    groupBy: ['provider'],
  })
  if (!row) return undefined
  const c = chargeOf(row.usd, row.priced, row.unpriced)
  return { chargeUsd: c.usd, complete: c.complete }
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

function openaiCsvLine(o: FinanceOpenAiBill): string {
  const said = (v: number | null, complete: boolean): string =>
    v === null ? 'unknown' : `${complete ? '' : 'at least '}${usd(v)}`
  const unread = o.unreadDays?.length ? ` · days not read in full=${o.unreadDays.join(' ')}` : ''
  return `# OpenAI, outside the check above (read from OpenAI, not compared with an invoice) · read=${said(o.readUsd, o.readComplete)} · charged=${said(o.chargedUsd, o.chargedComplete)}${unread}`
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
    ...(meta.check.openai ? [csvMetaLine(openaiCsvLine(meta.check.openai))] : []),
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
    if (c.openaiUsd !== undefined && c.openaiUsd !== 0) {
      lines.push(
        [csvEscape(c.displayName), csvEscape(region), OPENAI_BILL_PROVIDER, meta.month, chargeCsv(c.openaiUsd), 'false', c.openaiUsd === null ? UNKNOWN_CHARGE : c.openaiMayFall ? 'incomplete' : c.openaiComplete === false ? 'at-least' : 'not-invoiced', '', financeCode].join(','),
      )
    }
    for (const laneId of GITHUB_ALL_CHARGEBACK_LANES) {
      const lane = c.lanes.find((l) => l.lane === laneId)
      if (!lane || !lane.usd) continue
      const pending = !GITHUB_CHARGEABLE_LANE_SET.has(laneId) ? true : c.copilotPending
      lines.push(
        [csvEscape(c.displayName), csvEscape(region), 'github', meta.month, usd(lane.usd), String(pending), meta.githubState, laneId, financeCode].join(','),
      )
    }
  }
  return lines.join('\n') + '\n'
}
