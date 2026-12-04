import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { toolToVendor, VENDOR_LANES, VENDOR_LABELS, type Vendor } from '../../../shared/usage/vendor'
import {
  BILLED_NO_MODEL_KEY,
  BILLED_NO_MODEL_LABEL,
} from '../../../shared/reports/model-attribution'
import {
  CONSUMPTION_PROVIDERS,
  isChargeMeasure,
  providerMeasure,
  spendClassForMeasure,
  type ArmMeasure,
} from '../../../shared/reports/provider-measure'
import type {
  BilledAxisArm,
  BilledLaneAvailability,
  BilledLaneMeta,
  DriverRow,
} from '../../../shared/reports/types'
import { clipToDetailFloor } from '../../../shared/reports/provider-detail-floor'
import type { UsageWindow } from '../params'
import { providerRetentionMonths } from '../../usage/provider-retention'
import { withStableFloor } from './provider-floor'
import {
  fetchPeoplePage,
  PEOPLE_FIRST_PAGE,
  type PeoplePageMeta,
  type PeoplePageRequest,
} from './people-page'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const BILLED_AXES = ['region', 'practice', 'teammate', 'model', 'surface'] as const
export type BilledAxis = (typeof BILLED_AXES)[number]

export function isBilledAxis(axis: string): axis is BilledAxis {
  return (BILLED_AXES as readonly string[]).includes(axis)
}

const KNOWN_PROVIDERS = ['anthropic', 'github'] as const

export interface BilledAxisResult {
  rows: DriverRow[]
  headlineUsd: number
  billedLane: BilledLaneMeta
  people?: PeoplePageMeta
}

// why(provider): the bill is date-grained; pass the UTC date half of the window instant as a string, since timestamptz::date follows the session time zone.
function windowDates(range: UsageWindow): { startDate: string; endDate: string } {
  return { startDate: range.startIso.slice(0, 10), endDate: range.endIso.slice(0, 10) }
}

interface BilledGrainRow extends Record<string, unknown> {
  provider: string
  key: string | null
  label: string | null
  value: string
  cost_rows: string
  provider_value?: string
  provider_cost_rows?: string
}

function axisSelect(axis: BilledAxis): { key: SQL; label: SQL; join: SQL; groupBy: SQL } {
  switch (axis) {
    case 'region':
      return {
        key: sql`u.region_id::text`,
        label: sql`r.display_name`,
        join: sql`LEFT JOIN region r ON r.id = u.region_id`,
        groupBy: sql`u.region_id, r.display_name`,
      }
    case 'practice':
      return {
        key: sql`u.cost_owning_unit_id::text`,
        label: sql`cou.display_name`,
        join: sql`LEFT JOIN org_unit cou ON cou.id = u.cost_owning_unit_id`,
        groupBy: sql`u.cost_owning_unit_id, cou.display_name`,
      }
    case 'teammate':
      return {
        key: sql`u.teammate_id::text`,
        label: sql`COALESCE(t.display_name, t.email)`,
        join: sql`LEFT JOIN teammate t ON t.id = u.teammate_id`,
        groupBy: sql`u.teammate_id, t.display_name, t.email`,
      }
    case 'model':
      return {
        key: sql`u.model`,
        label: sql`u.model`,
        join: sql``,
        groupBy: sql`u.model`,
      }
    case 'surface':
      return {
        key: sql`u.tool`,
        label: sql`u.tool`,
        join: sql``,
        groupBy: sql`u.tool`,
      }
  }
}

function nullLabelFor(axis: BilledAxis): string {
  switch (axis) {
    case 'region':
      return 'Unassigned'
    case 'practice':
      return 'No Business Unit resolved'
    case 'teammate':
      return 'Not yet attributed to a person'
    case 'model':
      return BILLED_NO_MODEL_LABEL
    case 'surface':
      return VENDOR_LABELS.other
  }
}

function nullKeyFor(axis: BilledAxis): string {
  return axis === 'model' ? BILLED_NO_MODEL_KEY : `__null_${axis}`
}

export async function fetchBilledAxis(
  tx: Tx,
  clamp: SQL,
  range: UsageWindow,
  axis: BilledAxis,
  extraArms: readonly BilledAxisArm[] = [],
  people?: PeoplePageRequest,
  knownFloor?: string | null,
): Promise<BilledAxisResult> {
  if (knownFloor !== undefined) return fetchBilledAxisAt(tx, clamp, range, axis, extraArms, people, knownFloor)
  return withStableFloor(tx, (floor) => fetchBilledAxisAt(tx, clamp, range, axis, extraArms, people, floor))
}

async function fetchBilledAxisAt(
  tx: Tx,
  clamp: SQL,
  range: UsageWindow,
  axis: BilledAxis,
  extraArms: readonly BilledAxisArm[],
  people: PeoplePageRequest | undefined,
  floor: string | null,
): Promise<BilledAxisResult> {
  // why(invariant): the lane holds model and person detail for the retention window only; below the archive floor this reader answers nothing rather than a partial split, and says so.
  const detail = clipToDetailFloor(
    windowDates(range).startDate,
    windowDates(range).endDate,
    floor,
    providerRetentionMonths(),
  )
  const { startDate, endDate } = detail
  const { key, label, join, groupBy } = axisSelect(axis)
  const byPerson = axis === 'teammate'
  if (byPerson && extraArms.some((a) => isChargeMeasure(a.measure) && a.rows.length > 0)) {
    throw new Error('fetchBilledAxis: a per-person charge arm from the caller cannot be paged')
  }

  let personPage: Awaited<ReturnType<typeof fetchPeoplePage>> | null = null
  if (byPerson) {
    personPage = await fetchPeoplePage(
      tx,
      sql`
        SELECT COALESCE(u.teammate_id::text, ${nullKeyFor('teammate')}) AS key,
               CASE WHEN u.teammate_id IS NULL THEN ${nullLabelFor('teammate')}
                    ELSE COALESCE(t.display_name, t.email, u.teammate_id::text) END AS label,
               CASE WHEN u.teammate_id IS NULL THEN ${nullLabelFor('teammate')}
                    ELSE concat_ws(' ', t.display_name, t.email) END AS search,
               COALESCE(SUM(u.cost_usd), 0) AS usd
        FROM v_provider_usage_fact_current u
        LEFT JOIN teammate t ON t.id = u.teammate_id
        WHERE ${clamp}
          AND u.date >= ${startDate}::date
          AND u.date <  ${endDate}::date
          AND u.provider <> ALL(${sql.param([...CONSUMPTION_PROVIDERS])}::text[])
        GROUP BY u.teammate_id, t.display_name, t.email
        HAVING COALESCE(SUM(u.cost_usd), 0) <> 0`,
      people ?? { limit: PEOPLE_FIRST_PAGE, after: null, q: null },
    )
  }
  const pageKeys = personPage?.rows.map((r) => r.key) ?? []
  const everyone = people?.limit === 'all'

  const grain = byPerson
    ? await tx.execute<BilledGrainRow>(sql`
        SELECT provider, key, label, value::text AS value, cost_rows::text AS cost_rows,
               provider_value::text AS provider_value, provider_cost_rows::text AS provider_cost_rows
        FROM (
          SELECT u.provider                                     AS provider,
                 ${key}                                         AS key,
                 ${label}                                       AS label,
                 COALESCE(SUM(u.cost_usd), 0)                   AS value,
                 COUNT(*) FILTER (WHERE u.cost_usd IS NOT NULL) AS cost_rows,
                 SUM(COALESCE(SUM(u.cost_usd), 0)) OVER (PARTITION BY u.provider) AS provider_value,
                 SUM(COUNT(*) FILTER (WHERE u.cost_usd IS NOT NULL)) OVER (PARTITION BY u.provider) AS provider_cost_rows,
                 ROW_NUMBER() OVER (
                   PARTITION BY u.provider
                   ORDER BY COALESCE(SUM(u.cost_usd), 0) DESC, ${key} NULLS LAST
                 ) AS rn
          FROM v_provider_usage_fact_current u
          ${join}
          WHERE ${clamp}
            AND u.date >= ${startDate}::date
            AND u.date <  ${endDate}::date
          GROUP BY u.provider, ${groupBy}
        ) g
        WHERE ${everyone ? sql`TRUE` : sql`rn = 1 OR COALESCE(key, ${nullKeyFor('teammate')}) = ANY(${sql.param(pageKeys)}::text[])`}`)
    : await tx.execute<BilledGrainRow>(sql`
    SELECT u.provider                                     AS provider,
           ${key}                                         AS key,
           ${label}                                       AS label,
           COALESCE(SUM(u.cost_usd), 0)::text             AS value,
           COUNT(*) FILTER (WHERE u.cost_usd IS NOT NULL)::text AS cost_rows
    FROM v_provider_usage_fact_current u
    ${join}
    WHERE ${clamp}
      AND u.date >= ${startDate}::date
      AND u.date <  ${endDate}::date
    GROUP BY u.provider, ${groupBy}`)

  // why(security): availability is deliberately unclamped and yields booleans only, so it never reveals another scope's amounts.
  const derived = await tx.execute<{ provider: string; present: boolean }>(sql`
    SELECT provider, TRUE AS present
    FROM provider_usage_fact
    WHERE cost_usd IS NOT NULL
      AND date >= ${startDate}::date
      AND date <  ${endDate}::date
    GROUP BY provider`)
  const derivedInWindow = new Set<string>([...derived].map((d) => d.provider))

  const providers = new Set<string>([...KNOWN_PROVIDERS, ...[...grain].map((r) => r.provider)])
  const arms: BilledAxisArm[] = []
  for (const provider of providers) {
    const measure = providerMeasure(provider)
    const mine = [...grain].filter((r) => r.provider === provider)
    const inScopeCostRows = byPerson
      ? Number(mine[0]?.provider_cost_rows ?? 0)
      : mine.reduce((a, r) => a + Number(r.cost_rows), 0)
    const providerTotal = byPerson ? Number(mine[0]?.provider_value ?? 0) : null

    const availability: BilledLaneAvailability =
      inScopeCostRows > 0 ? 'present' : derivedInWindow.has(provider) ? 'none-in-scope' : 'no-data-yet'

    const pageSet = new Set(pageKeys)
    const shown = byPerson && !everyone
      ? mine.filter((r) => pageSet.has(r.key ?? nullKeyFor('teammate')))
      : mine
    const rows = rankRows(shown, axis, measure, providerTotal)
    arms.push({
      id: `${provider}:${measure}`,
      provider,
      measure,
      source: 'provider_usage_fact',
      availability,
      totalUsd: providerTotal ?? rows.reduce((a, r) => a + r.usd, 0),
      rows,
    })
  }
  arms.push(...extraArms)

  const rank = (p: string) => {
    const i = (KNOWN_PROVIDERS as readonly string[]).indexOf(p)
    return i === -1 ? KNOWN_PROVIDERS.length : i
  }
  arms.sort(
    (a, b) =>
      rank(a.provider) - rank(b.provider) ||
      a.provider.localeCompare(b.provider) ||
      Number(isChargeMeasure(b.measure)) - Number(isChargeMeasure(a.measure)),
  )

  const billedArms = arms.filter((a) => isChargeMeasure(a.measure))
  let rows: DriverRow[]
  let headlineUsd: number
  let peopleMeta: PeoplePageMeta | undefined
  if (byPerson) {
    const page = personPage!
    headlineUsd = page.meta.totalUsd
    peopleMeta = page.meta
    rows = page.rows.map((r) => ({
      key: r.key,
      label: r.label ?? r.key,
      usd: Number(r.usd),
      sharePct: headlineUsd > 0 ? Number(r.usd) / headlineUsd : 0,
      spendClass: spendClassForMeasure('billed'),
    }))
  } else {
    rows = foldArms(billedArms, axis)
    headlineUsd = rows.reduce((a, r) => a + r.usd, 0)
    for (const r of rows) r.sharePct = headlineUsd > 0 ? r.usd / headlineUsd : 0
  }

  return {
    ...(peopleMeta ? { people: peopleMeta } : {}),
    rows,
    headlineUsd,
    billedLane: {
      ...(detail.detailFrom
        ? { detailFrom: detail.detailFrom, detailNote: detail.detailNote, detailRetired: detail.retired }
        : {}),
      availability: rollUpAvailability(arms),
      billedUsd: headlineUsd,
      consumptionUsd: arms
        .filter((a) => a.measure === 'consumption')
        .reduce((a, arm) => a + arm.totalUsd, 0),
      arms,
    },
  }
}

function rollUpAvailability(arms: readonly BilledAxisArm[]): BilledLaneAvailability {
  if (arms.some((a) => a.availability === 'present')) return 'present'
  if (arms.some((a) => a.availability === 'none-in-scope')) return 'none-in-scope'
  return 'no-data-yet'
}

function rankRows(
  grain: readonly BilledGrainRow[],
  axis: BilledAxis,
  measure: ArmMeasure,
  totalOverride: number | null = null,
): DriverRow[] {
  const byKey = new Map<string, { label: string; usd: number }>()
  for (const r of grain) {
    const rawKey = axis === 'surface' ? toolToVendor(r.key) : r.key
    const k = rawKey ?? nullKeyFor(axis)
    const displayLabel =
      axis === 'surface'
        ? VENDOR_LABELS[k as Vendor]
        : (r.label ?? (r.key ? r.key : nullLabelFor(axis)))
    const acc = byKey.get(k) ?? { label: displayLabel, usd: 0 }
    acc.usd += Number(r.value)
    byKey.set(k, acc)
  }

  const entries = [...byKey.entries()].filter(([, v]) => v.usd !== 0)
  const total = totalOverride ?? entries.reduce((a, [, v]) => a + v.usd, 0)

  const ordered =
    axis === 'surface'
      ?
        entries.sort(
          ([a], [b]) => VENDOR_LANES.indexOf(a as Vendor) - VENDOR_LANES.indexOf(b as Vendor),
        )
      : entries.sort((a, b) => b[1].usd - a[1].usd)

  return ordered.map(([key, v]) => ({
    key,
    label: v.label,
    usd: v.usd,
    sharePct: total > 0 ? v.usd / total : 0,
    spendClass: spendClassForMeasure(measure),
  }))
}

function foldArms(arms: readonly BilledAxisArm[], axis: BilledAxis): DriverRow[] {
  const byKey = new Map<string, DriverRow>()
  for (const arm of arms) {
    for (const r of arm.rows) {
      const hit = byKey.get(r.key)
      if (hit) hit.usd += r.usd
      else byKey.set(r.key, { ...r })
    }
  }
  const out = [...byKey.values()]
  return axis === 'surface'
    ? out.sort((a, b) => VENDOR_LANES.indexOf(a.key as Vendor) - VENDOR_LANES.indexOf(b.key as Vendor))
    : out.sort((a, b) => b.usd - a.usd)
}
