import { sql } from 'drizzle-orm'
import {
  fetchPeoplePage,
  PEOPLE_FIRST_PAGE,
  type PeoplePageMeta,
  type PeoplePageRequest,
} from './people-page'
import type { ConcentrationStats } from '../../../shared/reports/concentration'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { toolToVendor, VENDOR_LANES, VENDOR_LABELS, type Vendor } from '../../../shared/usage/vendor'
import { OPENAI_BILL_PROVIDER, PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import { spendModelMix, toDriverRows } from '../../usage/spend'
import { GITHUB_USAGE_LANE_IDS } from '../../../shared/usage/github-surface'
import type { SpendLens } from '../../../shared/usage/lens'
import { isChargeMeasure } from '../../../shared/reports/provider-measure'
import type {
  BilledAxisArm,
  BilledLaneMeta,
  ChargebackCoverage,
  ChargebackGap,
  DriverRow,
  MeasureLane,
} from '../../../shared/reports/types'
import {
  foldDriverBreakdown,
  driverSurfaceBreakdown,
  driverProvenanceBreakdown,
  isMonthAlignedWindow,
  isPooledSurfaceOnly,
  type UsageWindow,
} from '../params'
import { clipToDetailFloor } from '../../../shared/reports/provider-detail-floor'
import { providerRetentionMonths } from '../../usage/provider-retention'
import { fetchBilledAxis, isBilledAxis } from './billed-axis'
import { withStableFloor } from './provider-floor'
import { fetchBudgetAxis } from './budget-axis'
import {
  fetchPooledChargebackArm,
  isPooledChargebackAxis,
  pooledChargebackAxisList,
  POOLED_CHARGEBACK_AXES,
  POOLED_CHARGEBACK_PROVIDER,
} from './pooled-chargeback-axis'
import { rollupFrom, scopeSql, type FinanceScope, type UsageScope } from './scope'
import { fetchSplitAxis, splitAxisChargebackCoverage } from './split-axis'
import { billExistsSql } from '../../usage/spend/billed'
import { isSplitAxis, type SplitAxis } from '../../../shared/reports/split-axes'
import {
  TEAMMATE_DRILL_FACTS_AGG,
  foldTeammateDrillFacts,
  teammateDrillDims,
  NO_TEAMMATE_DRILL_FACTS,
} from '../teammate-drill-facts'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const DEFAULT_PEOPLE_PAGE: PeoplePageRequest = { limit: PEOPLE_FIRST_PAGE, after: null, q: null }

const openaiSplitGap = (): ChargebackGap => ({
  provider: OPENAI_BILL_PROVIDER,
  reason: 'OpenAI’s charge is not split on this view, so it is not in this figure.',
})

export type DriverAxis = 'region' | 'practice' | 'teammate' | 'model' | 'project' | 'surface' | SplitAxis

export interface DriversResult {
  rows: DriverRow[]
  headlineUsd: number
  lane: MeasureLane
  billedLane?: BilledLaneMeta
  unallocatedUsd?: number
  axisNote?: string
  chargebackCoverage?: ChargebackCoverage
  people?: PeoplePageMeta
  concentration?: ConcentrationStats
}

function pooledAxisGap(axis: 'teammate' | 'model', offeredAxes: readonly string[]): ChargebackGap {
  const noun = axis === 'teammate' ? 'per-teammate' : 'per-model'
  const where = pooledChargebackAxisList(offeredAxes)
  return {
    provider: POOLED_CHARGEBACK_PROVIDER,
    reason:
      `Copilot bills pooled per Business Unit, so it has no ${noun} charge — this figure is Anthropic's alone.` +
      (where ? ` Break down by ${where} to see the Copilot charge.` : ''),
  }
}

function retiredGap(provider: string): ChargebackGap {
  return {
    provider,
    reason: `The ${provider} model and person detail for this window has been retired, so it is not in this figure. Totals by Business Unit go further back.`,
  }
}

function notDerivedGap(provider: string): ChargebackGap {
  return {
    provider,
    reason: `No ${provider} charge has been derived for this window yet, so it is not in this figure — a missing derivation, not a measured zero.`,
  }
}

// why(rbac): the lane is aliased u and clamps must use u.-qualified columns, since three branches join a second relation. The bill view takes the same clamp, so it may name only what both have: region_id, cost_owning_unit_id and teammate_id.
export async function fetchDrivers(
  tx: Tx,
  scope: UsageScope,
  range: UsageWindow,
  axis: DriverAxis,
  lens: SpendLens = 'usage',
  billing: {
    financeScope?: FinanceScope
    copilotChargeback?: boolean
    offeredAxes?: readonly string[]
    people?: PeoplePageRequest
    concentration?: boolean
  } = {},
): Promise<DriversResult> {
  const clamp = scopeSql(scope)
  const window = sql`u.day >= ${range.startIso.slice(0, 10)}::date AND u.day < ${range.endIso.slice(0, 10)}::date`

  if (axis === 'project') {
    const budget = await fetchBudgetAxis(tx, clamp, range, lens)
    return {
      rows: budget.rows,
      headlineUsd: budget.headlineUsd,
      lane: 'attributed',
      unallocatedUsd: budget.unallocatedUsd,
      ...(lens === 'chargeback'
        ? {
            chargebackCoverage: {
              providers: [],
              gaps: [
                {
                  provider: null,
                  reason:
                    "No provider bills at project grain and this axis does not split the bill, so these rows are attributed usage, not a cost of record. A project's chargeback figure is on its project page.",
                },
              ],
            } satisfies ChargebackCoverage,
          }
        : {}),
    }
  }

  if (isSplitAxis(axis)) {
    const split = await fetchSplitAxis(tx, axis, rollupFrom(scope, 'u'), sql`${clamp} AND ${window}`)
    return {
      rows: split.rows,
      headlineUsd: split.headlineUsd,
      lane: 'attributed',
      ...(split.axisNote ? { axisNote: split.axisNote } : {}),
      ...(lens === 'chargeback' ? { chargebackCoverage: splitAxisChargebackCoverage(axis) } : {}),
    }
  }

  if (lens === 'chargeback' && isBilledAxis(axis)) {
    return withStableFloor(tx, async (floor): Promise<DriversResult> => {
      const detail = clipToDetailFloor(
        range.startIso.slice(0, 10),
        range.endIso.slice(0, 10),
        floor,
        providerRetentionMonths(),
      )
      const pooledRange: UsageWindow = detail.detailFrom
        ? { startIso: `${detail.startDate}T00:00:00.000Z`, endIso: range.endIso }
        : range
      const extraArms: BilledAxisArm[] = []
      const gaps: ChargebackGap[] = []

      if (!isPooledChargebackAxis(axis)) {
        gaps.push(pooledAxisGap(axis, billing.offeredAxes ?? POOLED_CHARGEBACK_AXES))
      } else if (!billing.copilotChargeback) {
        gaps.push({
          provider: POOLED_CHARGEBACK_PROVIDER,
          reason:
            'The pooled Copilot chargeback is pending validation against the bill, so it is not in this figure — this is Anthropic’s charge alone.',
        })
      } else if (!isMonthAlignedWindow(range)) {
        gaps.push({
          provider: POOLED_CHARGEBACK_PROVIDER,
          reason:
            'The Copilot charge is raised monthly and pooled per Business Unit, so it is not in this figure for a part-month range — select whole months to include it.',
        })
      } else if (!billing.financeScope) {
        gaps.push({
          provider: POOLED_CHARGEBACK_PROVIDER,
          reason:
            'The Copilot charge is not in this figure: this caller resolved no Business Unit scope for the bill lane.',
        })
      } else {
        // why(invariant): the pooled Copilot arm clips at the same floor as the lane arms, so a headline never adds one period of Copilot to another of Anthropic. A window wholly below the floor has no arm at all.
        if (!detail.retired) {
          extraArms.push(
            await fetchPooledChargebackArm(tx, scopeSql(billing.financeScope), pooledRange, axis),
          )
        }
      }

      const openai = billExistsSql({
        basis: 'charged',
        provider: OPENAI_BILL_PROVIDER,
        window: { from: range.startIso.slice(0, 10), to: range.endIso.slice(0, 10) },
        // why(invariant): the people of the figure beside it, not the Business Units: a team below a unit holds none, and its people can still be charged.
        scope: { where: clamp },
      })
      const [openaiCharged] = await tx.execute<{ present: boolean }>(sql`SELECT ${openai} AS present`)
      if (openaiCharged?.present) gaps.push(openaiSplitGap())

      const billed = await fetchBilledAxis(tx, clamp, range, axis, extraArms, billing.people, floor)

      const chargeArms = billed.billedLane.arms.filter((a) => isChargeMeasure(a.measure))
      const derivedArms = chargeArms.filter((a) => a.availability !== 'no-data-yet')
      const derivedProviders = new Set(derivedArms.map((a) => a.provider))
      for (const provider of new Set(
        chargeArms.filter((a) => a.availability === 'no-data-yet').map((a) => a.provider),
      )) {
        if (derivedProviders.has(provider)) continue
        gaps.push(detail.retired ? retiredGap(provider) : notDerivedGap(provider))
      }

      return {
        rows: billed.rows,
        headlineUsd: billed.headlineUsd,
        lane: 'billed',
        billedLane: billed.billedLane,
        chargebackCoverage: { providers: [...derivedProviders], gaps },
        ...(billed.people ? { people: billed.people } : {}),
      }
    })
  }

  if (axis === 'teammate') {
    const pageReq = billing.people ?? DEFAULT_PEOPLE_PAGE
    const everyone = pageReq.limit === 'all'
    const page = everyone ? null : await fetchPeoplePage(
      tx,
      sql`
        SELECT u.teammate_id::text AS key, COALESCE(t.display_name, t.email) AS label,
               concat_ws(' ', t.display_name, t.email) AS search,
               COALESCE(SUM(u.cost_usd), 0) AS usd
        FROM v_usage_rollup_current u JOIN teammate t ON t.id = u.teammate_id
        WHERE ${clamp} AND ${window}
        GROUP BY u.teammate_id, t.display_name, t.email`,
      pageReq,
      {
        detail: sql`
          SELECT COALESCE(jsonb_agg(to_jsonb(g)), '[]'::jsonb) AS detail
          FROM (
            SELECT u.tool AS tool, u.usage_provenance AS provenance,
                   COALESCE(SUM(u.cost_usd), 0)::text AS value,
                   ${TEAMMATE_DRILL_FACTS_AGG}
            FROM v_usage_rollup_current u JOIN teammate t ON t.id = u.teammate_id
            WHERE ${clamp} AND ${window} AND u.teammate_id = p.key::uuid
            GROUP BY u.tool, u.usage_provenance
          ) g`,
        concentration: billing.concentration ?? false,
      },
    )
    type BreakdownRaw = {
      key: string | null
      label: string | null
      tool: string | null
      provenance: string | null
      value: string
      drill_is_active: boolean | null
      drill_is_provisional: boolean | null
    }
    const raws: BreakdownRaw[] = everyone
      ? [...(await tx.execute<BreakdownRaw>(sql`
          SELECT u.teammate_id::text AS key, COALESCE(t.display_name, t.email) AS label,
                 u.tool AS tool, u.usage_provenance AS provenance,
                 COALESCE(SUM(u.cost_usd), 0)::text AS value,
                 ${TEAMMATE_DRILL_FACTS_AGG}
          FROM v_usage_rollup_current u JOIN teammate t ON t.id = u.teammate_id
          WHERE ${clamp} AND ${window}
          GROUP BY u.teammate_id, t.display_name, t.email, u.tool, u.usage_provenance`))]
      : page!.rows.flatMap((p) =>
          ((p.detail ?? []) as Omit<BreakdownRaw, 'key' | 'label'>[]).map((d) => ({ ...d, key: p.key, label: p.label })),
        )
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
      const usd = p.usd
      const pooled = agg ? isPooledSurfaceOnly(agg.bySurface) : false
      return {
        key: p.key,
        label: p.label ?? agg?.label ?? 'Unattributed',
        usd,
        sharePct: headlineUsd > 0 ? usd / headlineUsd : 0,
        spendClass: pooled ? 'pooled-usage' : 'indicative',
        indicativeReason: pooled ? undefined : 'usage-not-yet-billed',
        surfaceBreakdown: driverSurfaceBreakdown(agg?.bySurface ?? new Map()),
        provenanceBreakdown: driverProvenanceBreakdown(agg?.byProvenance ?? new Map()),
        dims: teammateDrillDims(factsByKey.get(p.key) ?? NO_TEAMMATE_DRILL_FACTS),
      }
    })
    return {
      rows,
      headlineUsd,
      lane: 'attributed',
      people: meta,
      ...(page?.concentration ? { concentration: page.concentration } : {}),
    }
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
      FROM v_usage_rollup_current u
      WHERE ${clamp} AND ${window}
      GROUP BY u.tool, u.usage_provenance`)
    const folded = foldDriverBreakdown(raws).get('') ?? {
      label: null,
      total: 0,
      bySurface: new Map<Vendor, number>(),
      byProvenance: new Map<string, number>(),
    }
    const headlineUsd = folded.total
    const rows: DriverRow[] = [...folded.bySurface.entries()]
      .filter(([, usd]) => usd !== 0)
      .sort(([a], [b]) => VENDOR_LANES.indexOf(a) - VENDOR_LANES.indexOf(b))
      .map(([lane, usd]) => {
        const pooled = GITHUB_USAGE_LANE_IDS.includes(lane) && usd > 0
        const byProvenance = new Map<string, number>()
        for (const r of raws) {
          if (toolToVendor(r.tool) !== lane || !r.provenance) continue
          byProvenance.set(r.provenance, (byProvenance.get(r.provenance) ?? 0) + Number(r.value))
        }
        return {
          key: lane,
          label: VENDOR_LABELS[lane],
          usd,
          sharePct: headlineUsd > 0 ? usd / headlineUsd : 0,
          spendClass: pooled ? 'pooled-usage' : 'indicative',
          indicativeReason: pooled ? undefined : 'usage-not-yet-billed',
          provenanceBreakdown: driverProvenanceBreakdown(byProvenance),
        }
      })
    return { rows, headlineUsd, lane: 'attributed' }
  }

  if (axis === 'model') {
    // why(invariant): every other axis reads the rollup for the whole window, so the model axis reads it too: a gate that settles the window's last day leaves no live arm, and before the rollup refreshes its total is the same as theirs.
    const startDay = range.startIso.slice(0, 10)
    const endDay = range.endIso.slice(0, 10)
    const lastDay = new Date(Date.parse(`${endDay}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10)
    const mix = await spendModelMix(tx, {
      scope: { clamp: scope, gate: { settledThrough: lastDay, todayUtc: endDay } },
      window: { startIso: `${startDay}T00:00:00.000Z`, endIso: `${endDay}T00:00:00.000Z` },
    })
    const headlineUsd = mix.totalUsd
    const rows = toDriverRows(mix.rows, PROVIDER_CAPABILITIES, { denominatorUsd: headlineUsd }).map(
      ({ dims: _dims, gap_reason, ...r }, i): DriverRow => {
        const provenances = mix.rows[i]!.provenances
        return {
          ...r,
          indicativeReason: 'usage-not-yet-billed',
          ...(gap_reason ? { gap_reason } : {}),
          ...(provenances ? { provenanceBreakdown: driverProvenanceBreakdown(new Map(Object.entries(provenances))) } : {}),
        }
      },
    )
    return { rows, headlineUsd, lane: 'attributed' }
  }

  interface Raw extends Record<string, unknown> {
    key: string | null
    label: string | null
    value: string
    pooled: boolean
  }
  let raws: Raw[]
  if (axis === 'region') {
    raws = [
      ...(await tx.execute<Raw>(sql`
        SELECT u.region_id::text AS key, r.display_name AS label,
               COALESCE(SUM(u.cost_usd), 0)::text AS value, FALSE AS pooled
        FROM v_usage_rollup_current u LEFT JOIN region r ON r.id = u.region_id
        WHERE ${clamp} AND ${window}
        GROUP BY u.region_id, r.display_name
        ORDER BY SUM(u.cost_usd) DESC NULLS LAST`)),
    ]
  } else {
    raws = [
      ...(await tx.execute<Raw>(sql`
        SELECT cou.cost_owning_unit_id::text AS key, cou.cost_owning_unit_name AS label, COALESCE(SUM(u.cost_usd), 0)::text AS value, FALSE AS pooled
        FROM v_usage_rollup_current u
        -- why(perf): one cost-owner resolution through v_org_unit_cost_owner, not a correlated LATERAL per usage row.
        LEFT JOIN v_org_unit_cost_owner cou ON cou.org_unit_id = u.org_unit_id
        WHERE ${clamp} AND ${window}
        GROUP BY cou.cost_owning_unit_id, cou.cost_owning_unit_name
        ORDER BY SUM(u.cost_usd) DESC NULLS LAST`)),
    ]
  }

  const headlineUsd = raws.reduce((a, r) => a + Number(r.value), 0)
  const nullLabel = axis === 'region' ? 'Unassigned' : 'Unattributed'
  const rows: DriverRow[] = raws.map((r) => {
    const usd = Number(r.value)
    return {
      key: r.key ?? `__null_${axis}`,
      label: r.label ?? nullLabel,
      usd,
      sharePct: headlineUsd > 0 ? usd / headlineUsd : 0,
      spendClass: r.pooled ? 'pooled-usage' : 'indicative',
      indicativeReason: r.pooled ? undefined : 'usage-not-yet-billed',
    }
  })
  return { rows, headlineUsd, lane: 'attributed' }
}
