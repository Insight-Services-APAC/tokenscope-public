import type { Forecast } from '#shared/reports/types'
import { SECTION_A_USAGE_TOOLS } from '#shared/usage/vendor'
import { CLAUDE_CODE_TOOL } from '#shared/usage/surface'
import { COPILOT_CLI_TOOL, COPILOT_AGENT_TOOL } from '#shared/usage/github-surface'
import { M365_COPILOT_TOOL, MICROSOFT_LANE_LABEL } from '#shared/usage/microsoft-surface'
import { foldLaneSeries } from '../charts/fold-lanes'

export interface TrendPoint {
  x: string
  y: number
}
export interface TrendSeries {
  name: string
  key: string
  data: TrendPoint[]
}

export type RegionalTrendKey = 'claude-code' | 'copilot-cli' | 'copilot-agent' | 'm365-copilot' | 'other'

export interface RegionalTrendRow {
  day: string
  key: RegionalTrendKey
  value: number
}

export interface BuiltRegionalTrend {
  series: TrendSeries[]
  forecastFrom?: string
  dailyTotals: number[]
}

const LANE_NAMES: Record<RegionalTrendKey, string> = {
  [CLAUDE_CODE_TOOL]: 'Claude Code',
  [COPILOT_CLI_TOOL]: 'GitHub Copilot',
  [COPILOT_AGENT_TOOL]: 'Copilot Coding Agent',
  [M365_COPILOT_TOOL]: MICROSOFT_LANE_LABEL,
  other: 'Other',
}

const SECTION_A_KEYS = [...SECTION_A_USAGE_TOOLS, 'other'] as const satisfies readonly RegionalTrendKey[]

const VENDOR_META: Array<{ key: RegionalTrendKey; name: string }> = SECTION_A_KEYS.map((key) => ({
  key,
  name: LANE_NAMES[key],
}))

const ALWAYS_SHOWN = new Set<RegionalTrendKey>([CLAUDE_CODE_TOOL, COPILOT_CLI_TOOL])

function dayKey(month: string, dom: number): string {
  return `${month}-${String(dom).padStart(2, '0')}`
}

export function buildRegionalTrend(
  points: RegionalTrendRow[],
  forecast: Forecast | null,
  month: string | null,
): BuiltRegionalTrend {
  const byVendor = new Map<string, Map<string, number>>()
  const days = new Set<string>()
  for (const m of VENDOR_META) byVendor.set(m.key, new Map())
  for (const p of points) {
    const vm = byVendor.get(p.key)
    if (!vm) continue
    vm.set(p.day, (vm.get(p.day) ?? 0) + p.value)
    days.add(p.day)
  }
  const actualDays = [...days].sort()

  const dailyTotals = actualDays.map((d) =>
    VENDOR_META.reduce((a, m) => a + (byVendor.get(m.key)?.get(d) ?? 0), 0),
  )

  const vendorTotal = (key: string): number => {
    let t = 0
    for (const v of byVendor.get(key)?.values() ?? []) t += v
    return t
  }
  const activeVendors = VENDOR_META.filter((m) => ALWAYS_SHOWN.has(m.key) || vendorTotal(m.key) > 0)

  let forecastFrom: string | undefined
  const projectedDays: string[] = []
  if (forecast && month && forecast.asOfDate && forecast.daysElapsed > 0) {
    const asOfDom = Number(forecast.asOfDate.slice(8, 10))
    if (Number.isFinite(asOfDom) && asOfDom < forecast.daysInMonth) {
      for (let d = asOfDom + 1; d <= forecast.daysInMonth; d++) projectedDays.push(dayKey(month, d))
      forecastFrom = projectedDays[0]
    }
  }

  const built: TrendSeries[] = activeVendors.map((m) => {
    const vm = byVendor.get(m.key) ?? new Map<string, number>()
    const data: TrendPoint[] = actualDays.map((x) => ({ x, y: vm.get(x) ?? 0 }))
    if (forecastFrom && forecast && forecast.daysElapsed > 0 && month) {
      let mtd = 0
      for (const [d, val] of vm) if (d.startsWith(`${month}-`)) mtd += val
      const avgDaily = mtd / forecast.daysElapsed
      for (const x of projectedDays) data.push({ x, y: avgDaily })
    }
    return { name: m.name, key: m.key, data }
  })

  const folded = foldLaneSeries(built.map((s) => ({ lane: s.key, label: s.name, data: s.data })))
  const series: TrendSeries[] = folded.series.map((s) => ({ name: s.label, key: s.lane, data: s.data }))

  return { series, forecastFrom, dailyTotals }
}
