import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { GOVERNANCE_SETTING_META } from '../../shared/governance/settings-meta'
import { DETECTION_ON_FROM_KEY, WORK_SOURCE_SWITCH_KEYS } from '../../shared/work/stretch'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const GOV_VELOCITY_SPIKE_THRESHOLD = 'velocity.spike_threshold'
export const GOV_RECONCILIATION_GAP_THRESHOLD = 'reconciliation.gap_threshold'
export const GOV_RECONCILIATION_EPSILON_USD = 'reconciliation.epsilon_usd'
export const GOV_RECONCILIATION_LAG_BUFFER_HOURS = 'reconciliation.lag_buffer_hours'
export const GOV_DEFAULT_UNIT_WARN_THRESHOLD = 'placement.default_unit_warn_threshold'
export const GOV_PROJECTS_PM_OWN_REGION_ONLY = 'projects.pm_own_region_only'

export const GOV_WORK_ASSISTANT_SOURCE = WORK_SOURCE_SWITCH_KEYS.assistant
export const GOV_WORK_DETECTION_SOURCE = WORK_SOURCE_SWITCH_KEYS.detection
export const GOV_WORK_DETECTION_ON_FROM = DETECTION_ON_FROM_KEY

export type GovernanceSettingKey =
  | typeof GOV_VELOCITY_SPIKE_THRESHOLD
  | typeof GOV_RECONCILIATION_GAP_THRESHOLD
  | typeof GOV_RECONCILIATION_EPSILON_USD
  | typeof GOV_RECONCILIATION_LAG_BUFFER_HOURS
  | typeof GOV_DEFAULT_UNIT_WARN_THRESHOLD
  | typeof GOV_PROJECTS_PM_OWN_REGION_ONLY
  | typeof GOV_WORK_ASSISTANT_SOURCE
  | typeof GOV_WORK_DETECTION_SOURCE
  | typeof GOV_WORK_DETECTION_ON_FROM

export const GOVERNANCE_SETTING_BOUNDS: Record<
  GovernanceSettingKey,
  { min: number; max: number; minExclusive: boolean; integer: boolean }
> = GOVERNANCE_SETTING_META

export const GOVERNANCE_SWITCH_KEYS: readonly GovernanceSettingKey[] = [
  GOV_PROJECTS_PM_OWN_REGION_ONLY,
  GOV_WORK_ASSISTANT_SOURCE,
  GOV_WORK_DETECTION_SOURCE,
]

export const GOVERNANCE_PLATFORM_ONLY_KEYS: readonly GovernanceSettingKey[] = [
  GOV_RECONCILIATION_GAP_THRESHOLD,
  GOV_RECONCILIATION_EPSILON_USD,
  GOV_RECONCILIATION_LAG_BUFFER_HOURS,
  GOV_PROJECTS_PM_OWN_REGION_ONLY,
  GOV_WORK_DETECTION_ON_FROM,
]

export const GOVERNANCE_SETTING_KEYS = Object.keys(
  GOVERNANCE_SETTING_BOUNDS,
) as GovernanceSettingKey[]

export function isGovernanceSettingKey(key: string): key is GovernanceSettingKey {
  return key in GOVERNANCE_SETTING_BOUNDS
}

interface SettingRow extends Record<string, unknown> {
  key: string
  scope_type: string
  scope_id: string | null
  value_numeric: string
}

export async function resolveGovernanceSetting(
  db: Db,
  key: string,
  regionId?: string | null,
): Promise<number> {
  const resolved = await resolveGovernanceSettings(db, [key], regionId)
  return resolved[key]!
}

export async function resolveGovernanceSettings(
  db: Db,
  keys: string[],
  regionId?: string | null,
): Promise<Record<string, number>> {
  const rows = await db.execute<SettingRow>(sql`
    SELECT key, scope_type, scope_id::text AS scope_id, value_numeric::text AS value_numeric
      FROM governance_setting
     WHERE key IN ${keys}
       AND (scope_type = 'platform'
            OR (scope_type = 'region' AND scope_id = ${regionId ?? null}::uuid))
  `)
  const resolved: Record<string, number> = {}
  for (const r of rows) {
    if (r.scope_type === 'region' || !(r.key in resolved)) {
      resolved[r.key] = Number(r.value_numeric)
    }
  }
  const missing = keys.filter((k) => !(k in resolved))
  if (missing.length > 0) {
    throw new Error(
      `governance_setting has no platform row for key(s) ${missing.join(', ')} — ` +
        'migration 0049 seeds these, so this is a broken deploy, not a config gap',
    )
  }
  return resolved
}

export async function loadGovernanceSettingResolver(
  db: Db,
  key: string,
): Promise<(regionId: string | null) => number> {
  const rows = await db.execute<SettingRow>(sql`
    SELECT key, scope_type, scope_id::text AS scope_id, value_numeric::text AS value_numeric
      FROM governance_setting
     WHERE key = ${key}
  `)
  let platform: number | null = null
  const byRegion = new Map<string, number>()
  for (const r of rows) {
    if (r.scope_type === 'platform') platform = Number(r.value_numeric)
    else if (r.scope_id) byRegion.set(r.scope_id, Number(r.value_numeric))
  }
  if (platform === null) {
    throw new Error(
      `governance_setting has no platform row for key '${key}' — ` +
        'migration 0049 seeds it, so this is a broken deploy, not a config gap',
    )
  }
  const platformValue = platform
  return (regionId) => (regionId ? byRegion.get(regionId) ?? platformValue : platformValue)
}
