import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { GITHUB_CHARGEABLE_LANES } from '../../../shared/usage/github-surface'
import { chargeToVendor, VENDOR_LABELS, VENDOR_LANES, type Vendor } from '../../../shared/usage/vendor'
import { spendClassForMeasure } from '../../../shared/reports/provider-measure'
import type {
  BilledAxisArm,
  BilledLaneAvailability,
  DriverRow,
} from '../../../shared/reports/types'
import type { UsageWindow } from '../params'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const POOLED_CHARGEBACK_AXES = ['practice', 'region', 'surface'] as const
export type PooledChargebackAxis = (typeof POOLED_CHARGEBACK_AXES)[number]

export function isPooledChargebackAxis(axis: string): axis is PooledChargebackAxis {
  return (POOLED_CHARGEBACK_AXES as readonly string[]).includes(axis)
}

const POOLED_CHARGEBACK_AXIS_LABELS: Readonly<Record<PooledChargebackAxis, string>> = {
  practice: 'Practice',
  region: 'Region',
  surface: 'Surface',
}

export function pooledChargebackAxisList(
  offered: readonly string[] = POOLED_CHARGEBACK_AXES,
): string {
  const names = POOLED_CHARGEBACK_AXES.filter((a) => offered.includes(a)).map(
    (a) => POOLED_CHARGEBACK_AXIS_LABELS[a],
  )
  if (names.length === 0) return ''
  return names.length > 1
    ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
    : (names[0] as string)
}

export const POOLED_CHARGEBACK_PROVIDER = 'github'

export const POOLED_CHARGEBACK_ARM_ID = `${POOLED_CHARGEBACK_PROVIDER}:pooled-chargeback`

function chargeableLanes(): SQL {
  return sql.join(
    GITHUB_CHARGEABLE_LANES.map((lane) => sql`${lane}`),
    sql`, `,
  )
}

function axisSelect(axis: PooledChargebackAxis): {
  key: SQL
  label: SQL
  join: SQL
  groupBy: SQL
  nullKey: string
  nullLabel: string
} {
  switch (axis) {
    case 'practice':
      return {
        key: sql`u.cost_owning_unit_id::text`,
        label: sql`cou.display_name`,
        join: sql`LEFT JOIN org_unit cou ON cou.id = u.cost_owning_unit_id`,
        groupBy: sql`u.cost_owning_unit_id, cou.display_name`,
        nullKey: '__null_practice',
        nullLabel: 'No Business Unit resolved',
      }
    case 'region':
      return {
        key: sql`u.region_id::text`,
        label: sql`r.display_name`,
        join: sql`LEFT JOIN region r ON r.id = u.region_id`,
        groupBy: sql`u.region_id, r.display_name`,
        nullKey: '__null_region',
        nullLabel: 'Unassigned',
      }
    case 'surface':
      return {
        key: sql`u.tool`,
        label: sql`u.tool`,
        join: sql``,
        groupBy: sql`u.tool`,
        nullKey: 'other',
        nullLabel: VENDOR_LABELS.other,
      }
  }
}

export async function fetchPooledChargebackArm(
  tx: Tx,
  clamp: SQL,
  range: UsageWindow,
  axis: PooledChargebackAxis,
): Promise<BilledAxisArm> {
  const startDate = range.startIso.slice(0, 10)
  const endDate = range.endIso.slice(0, 10)
  const { key, label, join, groupBy, nullKey, nullLabel } = axisSelect(axis)
  const lanes = chargeableLanes()

  const grain = await tx.execute<{ key: string | null; label: string | null; value: string }>(sql`
    SELECT ${key}                                AS key,
           ${label}                              AS label,
           COALESCE(SUM(u.charge_usd), 0)::text  AS value
    FROM v_finance_copilot_pool_chargeback u
    ${join}
    WHERE ${clamp}
      AND u.tool IN (${lanes})
      AND u.period_month >= ${startDate}::date
      AND u.period_month <  ${endDate}::date
    GROUP BY ${groupBy}`)

  // why(security): availability is deliberately unclamped and yields a boolean only, never another scope's money.
  const derived = await tx.execute<{ present: boolean }>(sql`
    SELECT TRUE AS present
    FROM v_finance_copilot_pool_chargeback
    WHERE tool IN (${lanes})
      AND period_month >= ${startDate}::date
      AND period_month <  ${endDate}::date
    LIMIT 1`)

  const byKey = new Map<string, { label: string; usd: number }>()
  for (const r of grain) {
    // why(provider): the view's tool is the bill's own lane id, so fold it with chargeToVendor; toolToVendor would send every lane to other.
    const k = axis === 'surface' ? chargeToVendor(r.key) : (r.key ?? nullKey)
    const displayLabel =
      axis === 'surface' ? VENDOR_LABELS[k as Vendor] : (r.label ?? nullLabel)
    const acc = byKey.get(k) ?? { label: displayLabel, usd: 0 }
    acc.usd += Number(r.value)
    byKey.set(k, acc)
  }
  const entries = [...byKey.entries()].filter(([, v]) => v.usd !== 0)
  const totalUsd = entries.reduce((a, [, v]) => a + v.usd, 0)
  const rows: DriverRow[] = entries
    .sort(
      axis === 'surface'
        ?
          ([a], [b]) => VENDOR_LANES.indexOf(a as Vendor) - VENDOR_LANES.indexOf(b as Vendor)
        : (a, b) => b[1].usd - a[1].usd,
    )
    .map(([k, v]) => ({
      key: k,
      label: v.label,
      usd: v.usd,
      sharePct: totalUsd > 0 ? v.usd / totalUsd : 0,
      spendClass: spendClassForMeasure('pooled-chargeback'),
    }))

  const availability: BilledLaneAvailability =
    rows.length > 0 ? 'present' : [...derived].length > 0 ? 'none-in-scope' : 'no-data-yet'

  return {
    id: POOLED_CHARGEBACK_ARM_ID,
    provider: POOLED_CHARGEBACK_PROVIDER,
    measure: 'pooled-chargeback',
    source: 'v_finance_copilot_pool_chargeback',
    availability,
    totalUsd,
    rows,
  }
}
