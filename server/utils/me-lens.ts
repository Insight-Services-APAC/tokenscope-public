import { sql } from 'drizzle-orm'
import { settledArm, splitBounds, type RollupGate } from '../usage/rollup-gate'
import { liveRows } from '../usage/me-live-copy'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { SpendLens } from '../../shared/usage/lens'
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

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface MeQuota {
  total_usd: string
  base_allowance_usd: string
  allocation_usd: string
  quota_is_guide?: true
  projection: QuotaProjection
  counted?: { usd: string; assigned_usd: string; run_rate: RunRate }
  basis?: 'claude'
}

export interface MeHeadline {
  lane: SpendLens
  month: string
  mtd_usd: string
  run_rate: RunRate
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
  chargeable_usd: string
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
  usd: string
  subscription_type: string | null
}

export async function getMyChargeableMtd(
  tx: Tx,
  teammateId: string,
  now: Date = new Date(),
): Promise<string> {
  const monthStart = monthStartIsoFor(now).slice(0, 10)
  const today = now.toISOString().slice(0, 10)
  const rows = await tx.execute<{ usd: string }>(sql`
    SELECT COALESCE(SUM(bill_usd), 0)::text AS usd
      FROM v_finance_bill_chargeback
     WHERE teammate_id = ${teammateId}::uuid
       AND period_date >= ${monthStart}::date
       AND period_date <= ${today}::date
  `)
  return Number([...rows][0]?.usd ?? 0).toFixed(2)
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

export async function getMyBillingStates(
  tx: Tx,
  teammateId: string,
  declaredIn: MeDeclaredPersonal[] | PromiseLike<MeDeclaredPersonal[]>,
  now: Date = new Date(),
): Promise<MeBillingState[]> {
  const monthStart = monthStartIsoFor(now).slice(0, 10)
  const today = now.toISOString().slice(0, 10)
  const rowsP = tx.execute<{ state: string; tool: string; usd: string }>(sql`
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
      SELECT b.tool, SUM(b.bill_usd) AS usd
        FROM v_finance_bill_chargeback b
       WHERE b.teammate_id = ${teammateId}::uuid
         AND b.period_date >= ${monthStart}::date
         AND b.period_date <= ${today}::date
       GROUP BY b.tool
    )
    SELECT 'exempt'::text AS state, tool, usd::text AS usd FROM exempt  WHERE usd > 0
    UNION ALL
    SELECT 'charged'::text AS state, tool, usd::text AS usd FROM charged WHERE usd > 0
    ORDER BY state, tool
  `)
  const [rows, declared] = await Promise.all([rowsP, declaredIn])
  const provider = [...rows].map(
    (r): MeBillingState => ({
      tool: r.tool,
      label: toolLabel(r.tool),
      state: r.state === 'exempt' ? 'exempt' : 'charged',
      usd: Number(r.usd).toFixed(2),
      subscription_type: null,
    }),
  )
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
  return [
    ...personal,
    ...provider.filter((p) => p.state === 'exempt'),
    ...provider.filter((p) => p.state === 'charged'),
  ]
}

export async function buildMeHeadline(
  tx: Tx,
  args: {
    teammateId: string
    lane: SpendLens
    attributedUsageUsd: string
    // why(invariant): the quota is a Claude limit; its projection and run-rate are measured on this Claude-only month-to-date figure, never on attributedUsageUsd (which spans every tool).
    quotaUsageUsd?: string
    quotaAssignedUsd?: string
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
      mtd_usd: chargeable,
      run_rate: runRate(Number(chargeable), now),
      quota: null,
    }
  }

  const mtd = Number(args.attributedUsageUsd)
  const guide = args.quotaIsGuide ? { quota_is_guide: true as const } : {}
  const projectionOf = (usd: number): QuotaProjection =>
    args.quotaIsGuide ? { state: 'shared' } : quotaProjection(usd, Number(args.quotaUsd), now)
  if (args.quotaUsageUsd !== undefined) {
    const claudeAssigned = Math.max(0, Number(args.quotaAssignedUsd ?? 0))
    const claudeCounted = Math.max(0, Number(args.quotaUsageUsd) - claudeAssigned)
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
        projection: projectionOf(claudeCounted),
        counted: { usd: claudeCounted.toFixed(2), assigned_usd: claudeAssigned.toFixed(2), run_rate: runRate(claudeCounted, now) },
        basis: 'claude',
      },
    }
  }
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
      projection: projectionOf(counted),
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
  const [chargeable, declared, toolGaps, costCentre, billingStates] = await Promise.all([
    getMyChargeableMtd(tx, args.teammateId, now),
    declaredP,
    getMyToolGaps(tx, args.teammateId, now, args.gate ?? null),
    getMyCostCentre(tx, args.teammateId),
    getMyBillingStates(tx, args.teammateId, declaredP, now),
  ])
  const declaredUsage = declared.reduce((acc, d) => acc + Number(d.usage_mtd_usd), 0)
  return {
    attributed_usage_usd: Number(args.attributedUsageUsd).toFixed(2),
    provider_reported_usd: Number(args.providerReportedUsd).toFixed(2),
    chargeable_usd: chargeable,
    declared_personal: declared,
    declared_personal_usage_usd: declaredUsage.toFixed(2),
    tool_gaps: toolGaps,
    cost_centre: costCentre,
    billing_states: billingStates,
  }
}
