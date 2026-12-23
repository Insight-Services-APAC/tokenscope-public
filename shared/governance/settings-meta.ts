
export type GovernanceUnit = 'percent' | 'usd' | 'hours' | 'people' | 'switch' | 'date'

export interface GovernanceSettingMeta {
  unit: GovernanceUnit
  integer: boolean
  min: number
  max: number
  minExclusive: boolean
}

export const GOVERNANCE_SETTING_META = {
  'velocity.spike_threshold': { unit: 'percent', integer: false, min: 0, max: 10, minExclusive: true },
  'reconciliation.gap_threshold': { unit: 'percent', integer: false, min: 0, max: 1, minExclusive: true },
  'reconciliation.epsilon_usd': { unit: 'usd', integer: false, min: 0, max: 100, minExclusive: true },
  'reconciliation.lag_buffer_hours': { unit: 'hours', integer: true, min: 0, max: 720, minExclusive: false },
  'placement.default_unit_warn_threshold': { unit: 'people', integer: true, min: 0, max: 10_000, minExclusive: false },
  'projects.pm_own_region_only': { unit: 'switch', integer: true, min: 0, max: 1, minExclusive: false },
  'work.assistant_source': { unit: 'switch', integer: true, min: 0, max: 1, minExclusive: false },
  'work.detection_source': { unit: 'switch', integer: true, min: 0, max: 1, minExclusive: false },
  'work.detection_on_from': { unit: 'date', integer: true, min: 0, max: 4_102_444_800, minExclusive: false },
} as const satisfies Record<string, GovernanceSettingMeta>

export type GovernanceMetaKey = keyof typeof GOVERNANCE_SETTING_META

export function ratioToPercent(ratio: number): number {
  return Number((ratio * 100).toFixed(4))
}

export function percentToRatio(percent: number): number {
  return Number((percent / 100).toFixed(6))
}

export function storedToDisplay(unit: GovernanceUnit, stored: number): number {
  return unit === 'percent' ? ratioToPercent(stored) : stored
}

export function displayToStored(unit: GovernanceUnit, shown: number): number {
  return unit === 'percent' ? percentToRatio(shown) : shown
}

export function governanceValueProblem(meta: GovernanceSettingMeta, shown: number | null | undefined): string | null {
  if (shown === null || shown === undefined || typeof shown !== 'number' || !Number.isFinite(shown)) {
    return 'Enter a number.'
  }
  if (meta.integer && !Number.isInteger(shown)) return 'Use a whole number.'
  const stored = displayToStored(meta.unit, shown)
  const aboveMin = meta.minExclusive ? stored > meta.min : stored >= meta.min
  if (!aboveMin || stored > meta.max) {
    const lo = storedToDisplay(meta.unit, meta.min)
    const hi = storedToDisplay(meta.unit, meta.max)
    const sign = meta.unit === 'percent' ? '%' : ''
    return meta.minExclusive
      ? `Use more than ${lo}${sign} and at most ${hi}${sign}.`
      : `Use ${lo}${sign} to ${hi}${sign}.`
  }
  return null
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export function formatGovernanceValue(unit: GovernanceUnit, stored: number): string {
  const shown = storedToDisplay(unit, stored)
  switch (unit) {
    case 'percent': return `${shown}%`
    case 'usd': return `$${shown}`
    case 'hours': return plural(shown, 'hour', 'hours')
    case 'people': return plural(shown, 'person', 'people')
    case 'switch': return stored === 1 ? 'On' : 'Off'
    case 'date': return stored === 0 ? 'No date' : new Date(stored * 1000).toISOString().slice(0, 10)
  }
}
