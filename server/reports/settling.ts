import { monthRangeUtc } from '../utils/period'
import type { ProviderState, ProviderVendor, SettlingState } from '../../shared/reports/types'

export const DEFAULT_GITHUB_SETTLE_DAYS = 7
const ANTHROPIC_SETTLE_DAYS = 30
const USAGE_SETTLE_DAYS = 35

export interface SettleConfig {
  githubSettleDays?: number
}

function horizonDays(vendor: ProviderVendor, config?: SettleConfig): number {
  switch (vendor) {
    case 'anthropic':
      return ANTHROPIC_SETTLE_DAYS
    case 'github':
      return config?.githubSettleDays ?? DEFAULT_GITHUB_SETTLE_DAYS
    case 'usage':
      return USAGE_SETTLE_DAYS
  }
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000)
}

export function settlingState(
  month: string,
  vendor: ProviderVendor,
  now: Date,
  config?: SettleConfig,
): ProviderState {
  const { nextMonthStartUtc } = monthRangeUtc(month)

  if (now < nextMonthStartUtc) {
    return { vendor, state: 'estimated', closeRun: false }
  }

  const settlesAt = addDays(nextMonthStartUtc, horizonDays(vendor, config))
  const state: SettlingState = now < settlesAt ? 'settling' : 'settled'
  return { vendor, state, settlesAt: settlesAt.toISOString(), closeRun: false }
}

export function providerStatesForMonth(
  month: string,
  now: Date,
  config?: SettleConfig,
): ProviderState[] {
  const vendors: ProviderVendor[] = ['anthropic', 'github', 'usage']
  return vendors.map((v) => settlingState(month, v, now, config))
}

export function providerStatesForWindow(
  win: { monthStr: string | null; endIso: string },
  now: Date,
  config?: SettleConfig,
): ProviderState[] {
  const lastMonth =
    win.monthStr ?? new Date(new Date(win.endIso).getTime() - 86_400_000).toISOString().slice(0, 7)
  return providerStatesForMonth(lastMonth, now, config)
}
