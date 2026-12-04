import { denseDays, padOnto } from '#shared/reports/day-axis'
import type { Vendor } from '#shared/usage/vendor'
import type { ModelTierBand } from '#shared/reports/types'

export const VENDOR_LANE_COLORS: Readonly<Record<Vendor, string>> = {
  'claude': 'var(--lane-claude)',
  'claude-ai': 'var(--lane-claude-ai)',
  'claude-cowork': 'var(--lane-claude-cowork)',
  'claude-office': 'var(--lane-claude-office)',
  'claude-chrome': 'var(--lane-claude-chrome)',
  'claude-design': 'var(--lane-claude-design)',
  'claude-slack': 'var(--lane-claude-slack)',
  'claude-other': 'var(--lane-claude-other)',
  'copilot': 'var(--lane-copilot)',
  'copilot-agent': 'var(--lane-copilot-agent)',
  'copilot-license': 'var(--lane-copilot-license)',
  'copilot-usage': 'var(--lane-copilot-usage)',
  'copilot-unclassified': 'var(--lane-copilot-unclassified)',
  'microsoft': 'var(--lane-m365)',
  'other': 'var(--lane-other)',
}

export function vendorLaneColor(lane: Vendor): string {
  return VENDOR_LANE_COLORS[lane]
}

export const MODEL_TIER_COLORS: Readonly<Record<ModelTierBand, string>> = {
  frontier: 'var(--brand-hunger)',
  workhorse: 'var(--brand-harmony)',
  lightweight: 'var(--brand-vision)',
  specialised: 'var(--carbon-3)',
  unclassified: 'var(--carbon-3)',
}

export function modelTierColor(band: ModelTierBand): string {
  return MODEL_TIER_COLORS[band]
}

export const CHART_PALETTE = [
  'var(--brand-harmony)',
  'var(--brand-vision)',
  'var(--brand-zeal)',
  'var(--brand-hunger)',
  'var(--brand-heart)',
  'var(--carbon-3)',
] as const

export function seriesColor(index: number): string {
  return CHART_PALETTE[index % CHART_PALETTE.length]!
}

export function niceMax(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 1
  const pow = 10 ** Math.floor(Math.log10(max))
  for (const m of [1, 2, 5, 10]) {
    if (max <= m * pow) return m * pow
  }
  return 10 * pow
}

export function padDays<T>(
  rows: ReadonlyArray<T & { day: string }>,
  windowDays: number,
  endDay: string,
  zero: (day: string) => T & { day: string },
): Array<T & { day: string }> {
  return padOnto(rows, denseDays(endDay, windowDays), zero)
}

export function useChartScale() {
  return { CHART_PALETTE, seriesColor, niceMax, padDays, VENDOR_LANE_COLORS, vendorLaneColor }
}
