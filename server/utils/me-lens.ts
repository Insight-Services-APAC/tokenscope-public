import { centsUsd, partCentsNear } from '../usage/spend'
import { sql } from 'drizzle-orm'
import { settledArm, splitBounds, type RollupGate } from '../usage/rollup-gate'
import { liveRows } from '../usage/me-live-copy'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { SpendLens } from '../../shared/usage/lens'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { toolLabel } from '../../shared/usage/surface'
import { VENDOR_LABELS, toolToVendor } from '../../shared/usage/vendor'
import {
  OVER_EMISSION_MIN_USD,
  OVER_EMISSION_NO_BILL_FLOOR_USD,
  OVER_EMISSION_REASON_API_UNCORROBORATED,
  OVER_EMISSION_REL,
} from '../usage/over-emission-detection'
import { quotaProjection, runRate, type QuotaProjection, type RunRate } from '../usage/projections'
import { monthToDateWindow, monthStartIso as monthStartIsoFor } from './period'
import { rollupLive, liveOf } from '../usage/m365-lane'
import { billRowsSql } from '../usage/spend/billed'
import { chargeOf } from '../usage/spend/charge'
import { shiftUtcDay } from '../../shared/reports/clock'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface MeQuota {
  total_usd: string
  base_allowance_usd: string
  allocation_usd: string
  quota_is_guide?: true
  projection: QuotaProjection
  counted?: { usd: string; assigned_usd: string; run_rate: RunRate }
}

export interface MeHeadline {
  lane: SpendLens
  month: string
  // why(invariant): null, with the projection, when none of the charge has a price.
  mtd_usd: string | null
  charge_incomplete?: true
  run_rate: Omit<RunRate, 'projected_month_end_usd'> & { projected_month_end_usd: string | null }
  quota: MeQuota | null
}

export interface MeDeclaredPersonal {
  tool: string
  label: string
  subscription_type: string
  monthly_cost_usd: string
  declared_at: string
  usage_mtd_usd: string
}

export type MeToolGapState =
  | 'declared'
  | 'material_gap'
  | 'provider_record_missing'
  | 'nothing_to_disclose'

export interface MeToolGap {
  tool: string
  label: string
  attributed_usage_usd: string
  provider_reported_usd: string
  state: MeToolGapState
  has_open_review: boolean
}

export interface MeLensDisclosure {
  attributed_usage_usd: string
  provider_reported_usd: string
  chargeable_usd: string | null
  charge_incomplete?: true
  declared_personal: MeDeclaredPersonal[]
  declared_personal_usage_usd: string
  tool_gaps: MeToolGap[]
  cost_centre: string | null
  billing_states: MeBillingState[]
}

export type MeBillingStateKind = 'declared-personal' | 'exempt' | 'charged'

export interface MeBillingState {
  tool: string
  label: string
  state: MeBillingStateKind
  usd: string | null
  charge_incomplete?: true
  subscription_type: string | null
}

export interface MyCharge {
  // why(invariant): null when nothing in it has a price; complete false says it is only the priced part.
  usd: string | null
  complete: boolean
}

// why(invariant): one person's lines never hold the remainder, so nothing in them cancels and `complete` says it all.
function myChargeOf(usd: string | null | undefined, complete: boolean | null | undefined): MyCharge {
  const c = chargeOf(usd, complete, 0)
  return { usd: c.usd === null ? null : (c.complete ? c.usd : codexLowerBoundUsd(c.usd)).toFixed(2), complete: c.complete }
}

const myChargedRows = (teammateId: string, now: Date, by: 'person' | 'product') =>
  billRowsSql({
    basis: 'charged',
    held: 'person',
    window: { from: monthStartIsoFor(now).slice(0, 10), to: shiftUtcDay(now.toISOString().slice(0, 10), 1) },
    scope: { teammateId },
    groupBy: [by],
  })

export async function getMyChargeableMtd(tx: Tx, teammateId: string, now: Date = new Date()): Promise<MyCharge> {
  const rows = await tx.execute<{ usd: string | null; complete: boolean | null }>(sql`
    SELECT b.usd::text AS usd, b.complete FROM (${myChargedRows(teammateId, now, 'person')}) b
  `)
  const row = [...rows][0]
  return myChargeOf(row?.usd, row?.complete)
}

export async function getMyDeclaredPersonal(
  tx: Tx,
  teammateId: string,
  now: Date = new Date(),
  gate: RollupGate | null = null,
): Promise<MeDeclaredPersonal[]> {
  const monthStartIso = monthStartIsoFor(now)
  const spendEndIso = monthToDateWindow(now).endIso
  // why(perf): declaration usage reads the rollup for settled days and live rows only for the rest, as a whole live month costs about 2 s
  const bounds = gate ? splitBounds(gate, { startIso: monthStartIso, endIso: spendEndIso }) : null
  const lower = sql`GREATEST(${monthStartIso}::timestamptz, psd.declared_at)`
  const firstWholeDay = sql`(CASE WHEN ${lower} = date_trunc('day', ${lower})
                                  THEN ${lower}::date ELSE ${lower}::date + 1 END)`
  // why(perf): a month with no settled day yet (its first UTC day) is all live, and still reads the request's copy of today's rows rather than the view.
  const settled = gate && bounds && bounds.rollupTo !== null
    ? sql`
           COALESCE((
             SELECT SUM(r.cost_usd) FROM ${rollupLive} r
              WHERE r.teammate_id = psd.teammate_id AND r.tool = psd.tool
                AND r.day >= ${firstWholeDay} AND r.day <= ${bounds.rollupTo}::date
           ), 0)
         -- why(perf): two ranges, not one range with an OR, which would still read the whole month
         + COALESCE((
             SELECT SUM(u.cost_usd) FROM ${liveOf('v_resolved_usage')} u
              WHERE u.teammate_id = psd.teammate_id AND u.tool = psd.tool
                AND u.ts_event >= ${lower}
                AND u.ts_event < LEAST(${firstWholeDay}::timestamptz, ${bounds.liveFrom}::timestamptz)
           ), 0) + `
    : sql``
  const usage = gate && bounds
    ? sql`${settled}COALESCE((
             SELECT SUM(u.cost_usd) FROM ${liveRows(gate, teammateId, bounds.liveFrom, spendEndIso)} u
              WHERE u.teammate_id = psd.teammate_id AND u.tool = psd.tool
                AND u.ts_event >= GREATEST(${lower}, ${bounds.liveFrom}::timestamptz)
                AND u.ts_event < ${spendEndIso}::timestamptz
           ), 0)`
    : null
  const rows = await tx.execute<{
    tool: string
    subscription_type: string
    monthly_cost_usd: string
    declared_at: string
    usage_usd: string
  }>(sql`
    SELECT psd.tool,
           psd.subscription_type,
           psd.monthly_cost_usd::text AS monthly_cost_usd,
           psd.declared_at::text      AS declared_at,
           (${usage ?? sql`COALESCE((
             SELECT SUM(u.cost_usd)
               FROM ${liveOf('v_resolved_usage')} u
              WHERE u.teammate_id = psd.teammate_id
                AND u.tool = psd.tool
                AND u.ts_event >= GREATEST(${monthStartIso}::timestamptz, psd.declared_at)
                AND u.ts_event <  ${spendEndIso}::timestamptz
           ), 0)`})::text AS usage_usd
      FROM personal_subscription_declaration psd
     WHERE psd.teammate_id = ${teammateId}::uuid
       AND psd.revoked_at IS NULL
       AND psd.declared_at < ${spendEndIso}::timestamptz
     ORDER BY psd.tool
  `)
  return [...rows].map((r) => ({
    tool: r.tool,
    label: toolLabel(r.tool),
    subscription_type: r.subscription_type,
    monthly_cost_usd: Number(r.monthly_cost_usd).toFixed(2),
    declared_at: r.declared_at,
    usage_mtd_usd: Number(r.usage_usd).toFixed(2),
  }))
}

export function gapIsMaterial(attributedUsd: number, providerReportedUsd: number): boolean {
  if (providerReportedUsd <= 0) return false
  const over = attributedUsd - providerReportedUsd
  return over > Math.max(OVER_EMISSION_MIN_USD, OVER_EMISSION_REL * providerReportedUsd)
}

export function classifyToolGap(args: {
  attributedUsd: number
  providerReportedUsd: number
  isDeclared: boolean
}): MeToolGapState {
  if (args.isDeclared) return 'declared'
  if (args.providerReportedUsd > 0) {
    return gapIsMaterial(args.attributedUsd, args.providerReportedUsd)
      ? 'material_gap'
      : 'nothing_to_disclose'
  }
  return args.attributedUsd > OVER_EMISSION_NO_BILL_FLOOR_USD
    ? 'provider_record_missing'
    : 'nothing_to_disclose'
}

export async function getMyToolGaps(
  tx: Tx,
  teammateId: string,
  now: Date = new Date(),
  gate: RollupGate | null = null,
): Promise<MeToolGap[]> {
  const monthStartIso = monthStartIsoFor(now)
  const spendEndIso = monthToDateWindow(now).endIso
  const monthStartDay = monthStartIso.slice(0, 10)
  const tb = gate ? splitBounds(gate, { startIso: monthStartIso, endIso: spendEndIso }) : null
  const attributedSource = gate && tb
    ? sql`
        ${settledArm(tb, sql`SELECT r.tool, r.cost_usd
          FROM ${rollupLive} r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND r.day >= ${tb.rollupFrom}::date
           AND r.day <= ${tb.rollupTo}::date`)}
        SELECT u.tool, u.cost_usd
          FROM ${liveRows(gate, teammateId, tb.liveFrom, spendEndIso)} u
         WHERE u.teammate_id = ${teammateId}::uuid
           AND u.ts_event >= ${tb.liveFrom}::timestamptz
           AND u.ts_event <  ${spendEndIso}::timestamptz`
    : sql`
        SELECT u.tool, u.cost_usd
          FROM ${liveOf('v_resolved_usage')} u
         WHERE u.teammate_id = ${teammateId}::uuid
           AND u.ts_event >= ${monthStartIso}::timestamptz
           AND u.ts_event <  ${spendEndIso}::timestamptz`

  const rows = await tx.execute<{
    tool: string
    attributed_usd: string
    reported_usd: string
    is_declared: boolean
    has_open_review: boolean
  }>(sql`
    WITH attributed AS (
      SELECT a.tool, SUM(a.cost_usd) AS usd
        FROM (${attributedSource}) a
       GROUP BY a.tool
    ),
    reported AS (
      SELECT d.tool, SUM(d.usage_usd) AS usd
        FROM v_teammate_usage_daily d
       WHERE d.teammate_id = ${teammateId}::uuid
         AND d.day >= ${monthStartDay}::date
       GROUP BY d.tool
    ),
    declared AS (
      SELECT DISTINCT psd.tool
        FROM personal_subscription_declaration psd
       WHERE psd.teammate_id = ${teammateId}::uuid
         AND psd.revoked_at IS NULL
    ),
    reviewed AS (
      SELECT DISTINCT oe.tool
        FROM over_emission oe
       WHERE oe.teammate_id = ${teammateId}::uuid
         AND oe.state = 'open'
         AND oe.over_usd > 0
         AND oe.day >= ${monthStartDay}::date
         AND oe.reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED}
    )
    SELECT a.tool,
           a.usd::text                     AS attributed_usd,
           COALESCE(r.usd, 0)::text        AS reported_usd,
           (d.tool IS NOT NULL)            AS is_declared,
           (rv.tool IS NOT NULL)           AS has_open_review
      FROM attributed a
      LEFT JOIN reported r  ON r.tool  = a.tool
      LEFT JOIN declared d  ON d.tool  = a.tool
      LEFT JOIN reviewed rv ON rv.tool = a.tool
     WHERE a.usd > 0
     ORDER BY a.tool
  `)
  return [...rows].map((r) => {
    const attributedUsd = Number(r.attributed_usd)
    const providerReportedUsd = Number(r.reported_usd)
    return {
      tool: r.tool,
      label:
        toolToVendor(r.tool) === 'other'
          ? toolLabel(r.tool)
          : VENDOR_LABELS[toolToVendor(r.tool)],
      attributed_usage_usd: attributedUsd.toFixed(2),
      provider_reported_usd: providerReportedUsd.toFixed(2),
      state: classifyToolGap({
        attributedUsd,
        providerReportedUsd,
        isDeclared: r.is_declared,
      }),
      has_open_review: r.has_open_review,
    }
  })
}

export async function getMyCostCentre(tx: Tx, teammateId: string): Promise<string | null> {
  const rows = await tx.execute<{ region_name: string; unit_name: string }>(sql`
    SELECT r.display_name          AS region_name,
           c.cost_owning_unit_name AS unit_name
      FROM teammate t
      JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
      JOIN region r                ON r.id = c.cost_owning_unit_region_id
     WHERE t.id = ${teammateId}::uuid
  `)
  const row = [...rows][0]
  if (!row?.region_name || !row?.unit_name) return null
  return `${row.region_name} · ${row.unit_name}`
}

// why(perf): the total and the per-product states come from one read of the person's charged bill.
export async function getMyBilling(
  tx: Tx,
  teammateId: string,
  declaredIn: MeDeclaredPersonal[] | PromiseLike<MeDeclaredPersonal[]>,
  now: Date = new Date(),
): Promise<{ states: MeBillingState[]; charge: MyCharge }> {
  const monthStart = monthStartIsoFor(now).slice(0, 10)
  const today = now.toISOString().slice(0, 10)
  const rowsP = tx.execute<{ state: string; tool: string | null; usd: string | null; complete: boolean }>(sql`
    WITH exempt AS (
      SELECT a.tool, SUM(a.cost_usd) AS usd
        FROM actual_spend a
       WHERE a.teammate_id = ${teammateId}::uuid
         AND a.chargeback_exempt
         AND a.governance_verdict_source = 'governance:tracked'
         AND a.date >= ${monthStart}::date
         AND a.date <= ${today}::date
       GROUP BY a.tool
    ),
    charged AS (
      SELECT b.product AS tool, b.usd, b.complete FROM (${myChargedRows(teammateId, now, 'product')}) b
    )
    SELECT 'exempt'::text AS state, tool, usd::text AS usd, TRUE AS complete FROM exempt WHERE usd > 0
    UNION ALL
    SELECT 'charged'::text, tool, usd::text, complete FROM charged WHERE usd > 0 OR NOT complete
    UNION ALL
    SELECT 'total'::text, NULL, SUM(usd)::text, COALESCE(bool_and(complete), TRUE) FROM charged
    ORDER BY state, tool
  `)
  const [rows, declared] = await Promise.all([rowsP, declaredIn])
  const all = [...rows]
  const total = all.find((r) => r.state === 'total')
  const charge = myChargeOf(total?.usd, total?.complete)
  // why(invariant): the charged lines take the total's cents, so they add up to the amount above them.
  const cut = new Map(
    charge.complete && charge.usd !== null
      ? partCentsNear(all.flatMap((r) => (r.state === 'charged' && r.tool !== null ? [{ tool: r.tool, usd: Number(r.usd) }] : [])), (r) => r.tool, Math.round(Number(charge.usd) * 100), false).map((r) => [r.tool, centsUsd(r.cents)])
      : [],
  )
  const provider = all.flatMap((r): MeBillingState[] => {
    if (r.tool === null) return []
    const c = myChargeOf(r.usd, r.complete)
    return [{
      tool: r.tool,
      label: toolLabel(r.tool),
      state: r.state === 'exempt' ? 'exempt' : 'charged',
      usd: r.state === 'charged' ? (cut.get(r.tool) ?? c.usd) : c.usd,
      ...(c.complete ? {} : { charge_incomplete: true as const }),
      subscription_type: null,
    }]
  })
  const personal = declared
    .filter((d) => Number(d.usage_mtd_usd) > 0)
    .map(
      (d): MeBillingState => ({
        tool: d.tool,
        label: d.label,
        state: 'declared-personal',
        usd: d.usage_mtd_usd,
        subscription_type: d.subscription_type,
      }),
    )
  return {
    states: [...personal, ...provider.filter((p) => p.state === 'exempt'), ...provider.filter((p) => p.state === 'charged')],
    charge,
  }
}

export async function buildMeHeadline(
  tx: Tx,
  args: {
    teammateId: string
    lane: SpendLens
    // why(invariant): the quota is one figure for every tool, so this is all of the person's usage this month, on a project or not.
    attributedUsageUsd: string
    baseAllowanceUsd: string
    allocationUsd: string
    // why(invariant): an even share of a shared budget is no limit (a colleague may use less), and spend on a budget with no part for this person has nothing to be measured against, so a quota with either is never called exhausted or running out.
    quotaIsGuide?: boolean
    quotaUsd: string
    assignedUsageUsd?: string
    now?: Date
  },
): Promise<MeHeadline> {
  const now = args.now ?? new Date()
  const month = monthStartIsoFor(now).slice(0, 7)

  if (args.lane === 'chargeback') {
    const chargeable = await getMyChargeableMtd(tx, args.teammateId, now)
    return {
      lane: 'chargeback',
      month,
      mtd_usd: chargeable.usd,
      ...(chargeable.complete ? {} : { charge_incomplete: true as const }),
      run_rate: { ...runRate(Number(chargeable.usd ?? 0), now), ...(chargeable.usd === null ? { projected_month_end_usd: null } : {}) },
      quota: null,
    }
  }

  const mtd = Number(args.attributedUsageUsd)
  const guide = args.quotaIsGuide ? { quota_is_guide: true as const } : {}
  const assigned = Math.max(0, Number(args.assignedUsageUsd ?? 0))
  const counted = Math.max(0, mtd - assigned)
  return {
    lane: 'usage',
    month,
    mtd_usd: Number(args.attributedUsageUsd).toFixed(2),
    run_rate: runRate(mtd, now),
    quota: {
      total_usd: args.quotaUsd,
      base_allowance_usd: args.baseAllowanceUsd,
      allocation_usd: args.allocationUsd,
      ...guide,
      projection: args.quotaIsGuide ? { state: 'shared' } : quotaProjection(counted, Number(args.quotaUsd), now),
      ...(assigned > 0
        ? { counted: { usd: counted.toFixed(2), assigned_usd: assigned.toFixed(2), run_rate: runRate(counted, now) } }
        : {}),
    },
  }
}

export async function buildMeLensDisclosure(
  tx: Tx,
  args: {
    teammateId: string
    attributedUsageUsd: string
    providerReportedUsd: string
    now?: Date
    gate?: RollupGate | null
  },
): Promise<MeLensDisclosure> {
  const now = args.now ?? new Date()
  const declaredP = getMyDeclaredPersonal(tx, args.teammateId, now, args.gate ?? null)
  const [declared, toolGaps, costCentre, billing] = await Promise.all([
    declaredP,
    getMyToolGaps(tx, args.teammateId, now, args.gate ?? null),
    getMyCostCentre(tx, args.teammateId),
    getMyBilling(tx, args.teammateId, declaredP, now),
  ])
  const declaredUsage = declared.reduce((acc, d) => acc + Number(d.usage_mtd_usd), 0)
  return {
    attributed_usage_usd: Number(args.attributedUsageUsd).toFixed(2),
    provider_reported_usd: Number(args.providerReportedUsd).toFixed(2),
    chargeable_usd: billing.charge.usd,
    ...(billing.charge.complete ? {} : { charge_incomplete: true as const }),
    declared_personal: declared,
    declared_personal_usage_usd: declaredUsage.toFixed(2),
    tool_gaps: toolGaps,
    cost_centre: costCentre,
    billing_states: billing.states,
  }
}
