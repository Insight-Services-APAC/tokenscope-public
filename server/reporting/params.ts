import { incompleteFlag, knownCharge, type Charge } from '../usage/spend/charge'
import { z } from 'zod'
import { createError } from 'h3'
import {
  MONTH_REGEX,
  monthKeyUtc,
  monthRangeUtc,
  daysInMonthUtc,
  type MonthRangeUtc,
} from '../utils/period'
import type {
  SeasonalityCell,
  ChargeDowBucket,
  UsageSurfaceWeeklyCell,
  BilledLaneMeta,
  ChargebackCoverage,
  DriverSurfaceAmount,
  DriverProvenanceAmount,
} from '../../shared/reports/types'
import { csvEscape } from '../utils/csv-escape'
import { toolToVendor, VENDOR_LANES, VENDOR_LABELS, type Vendor } from '../../shared/usage/vendor'
import { GITHUB_USAGE_LANE_IDS } from '../../shared/usage/github-surface'
import { USAGE_PROVENANCE_VALUES } from '../../shared/usage/provenance'

export const REPORT_FORMATS = ['json', 'csv'] as const
export type ReportFormat = (typeof REPORT_FORMATS)[number]

export const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

export const MAX_RANGE_DAYS = 400

export const reportBaseParams = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  format: z.enum(REPORT_FORMATS).default('json'),
})

export interface ResolvedMonth {
  month: string
  range: MonthRangeUtc
}

export function resolveReportMonth(
  monthParam: string | undefined,
  opts: { now?: Date; monthFloor?: string } = {},
): ResolvedMonth {
  const now = opts.now ?? new Date()
  const month = monthParam ?? monthKeyUtc(now)
  if (opts.monthFloor && month < opts.monthFloor) {
    throw createError({
      statusCode: 400,
      statusMessage: 'month before floor',
      data: {
        type: 'https://tokenscope.example.com/errors/month-floor',
        title: 'Month before scope floor',
        status: 400,
        detail: `Requested month ${month} is before the earliest month with data (${opts.monthFloor}).`,
      },
    })
  }
  return { month, range: monthRangeUtc(month) }
}


export interface ResolvedRange {
  from: string
  to: string
  startIso: string
  endIso: string
}

function parseUtcDate(s: string): { y: number; m: number; d: number } | null {
  if (!DATE_REGEX.test(s)) return null
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const d = Number(s.slice(8, 10))
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return { y, m, d }
}

function badRange(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'invalid date range',
    data: {
      type: 'https://tokenscope.example.com/errors/date-range',
      title: 'Invalid date range',
      status: 400,
      detail,
    },
  })
}

export function resolveReportRange(query: {
  from?: string | undefined
  to?: string | undefined
}): ResolvedRange | null {
  const { from, to } = query
  if (from == null && to == null) return null
  if (from == null || to == null) {
    badRange('Both `from` and `to` are required for a custom date range.')
  }
  const f = parseUtcDate(from)
  const t = parseUtcDate(to)
  if (!f) badRange(`\`from\` is not a valid YYYY-MM-DD date: ${from}`)
  if (!t) badRange(`\`to\` is not a valid YYYY-MM-DD date: ${to}`)
  if (from > to) badRange(`\`from\` (${from}) must not be after \`to\` (${to}).`)
  // why(perf): the span cap stops a wide range scanning full history.
  const spanDays =
    (Date.UTC(t.y, t.m - 1, t.d) - Date.UTC(f.y, f.m - 1, f.d)) / 86_400_000 + 1
  if (spanDays > MAX_RANGE_DAYS) {
    badRange(`Custom range spans ${spanDays} days; the maximum is ${MAX_RANGE_DAYS}.`)
  }
  return {
    from,
    to,
    startIso: new Date(Date.UTC(f.y, f.m - 1, f.d)).toISOString(),
    endIso: new Date(Date.UTC(t.y, t.m - 1, t.d + 1)).toISOString(),
  }
}

export interface UsageWindow {
  startIso: string
  endIso: string
}

// why(provider): Copilot pooled chargeback is monthly with no daily grain; fold it only over a month-aligned window.
export function isMonthAlignedWindow(window: UsageWindow): boolean {
  const isMonthStartInstant = (iso: string): boolean => {
    const d = new Date(iso)
    return (
      d.getUTCDate() === 1 &&
      d.getUTCHours() === 0 &&
      d.getUTCMinutes() === 0 &&
      d.getUTCSeconds() === 0 &&
      d.getUTCMilliseconds() === 0
    )
  }
  return isMonthStartInstant(window.startIso) && isMonthStartInstant(window.endIso)
}


export interface ResolvedWindow {
  startIso: string
  endIso: string
  isMonth: boolean
  monthStr: string | null
  from: string
  to: string
  monthRange: MonthRangeUtc | null
}

export function resolveReportWindow(
  query: { month?: string | undefined; from?: string | undefined; to?: string | undefined },
  opts: { now?: Date; monthFloor?: string } = {},
): ResolvedWindow {
  const range = resolveReportRange(query)
  if (range) {
    return {
      startIso: range.startIso,
      endIso: range.endIso,
      isMonth: false,
      monthStr: null,
      from: range.from,
      to: range.to,
      monthRange: null,
    }
  }
  const { month, range: mr } = resolveReportMonth(query.month, opts)
  const toDate = new Date(mr.nextMonthStartUtc.getTime() - 86_400_000).toISOString().slice(0, 10)
  return {
    startIso: mr.startIso,
    endIso: mr.endIso,
    isMonth: true,
    monthStr: month,
    from: mr.startIso.slice(0, 10),
    to: toDate,
    monthRange: mr,
  }
}

export function momPaceWindow(monthRange: MonthRangeUtc, asOf: Date): UsageWindow {
  const prev = monthRangeUtc(monthKeyUtc(new Date(monthRange.monthStartUtc.getTime() - 1)))
  const days = Math.min(asOf.getUTCDate(), daysInMonthUtc(prev.monthStartUtc))
  const prevEnd = new Date(prev.monthStartUtc.getTime() + days * 86_400_000)
  return { startIso: prev.startIso, endIso: prevEnd.toISOString() }
}

export function buildSeasonality(
  rows: { iso_week: string; dow: number | string; value: string | number }[],
): { weeks: string[]; cells: SeasonalityCell[] } {
  const weeks = [...new Set(rows.map((r) => r.iso_week))].sort()
  const weekIdx = new Map(weeks.map((w, i) => [w, i]))
  const cells: SeasonalityCell[] = rows.map((r) => ({
    dow: Number(r.dow),
    weekIdx: weekIdx.get(r.iso_week)!,
    value: Number(r.value),
  }))
  return { weeks, cells }
}

export function fillDowBuckets(byDow: Map<number, Charge>): ChargeDowBucket[] {
  return Array.from({ length: 7 }, (_, dow) => {
    const c = byDow.get(dow) ?? knownCharge(0)
    return { dow, chargeUsd: c.usd, ...incompleteFlag(c) }
  })
}

const WEEKLY_LANE_ORDER = new Map<string, number>(VENDOR_LANES.map((l, i) => [l, i]))

export function mergeWeeklyLaneRows(
  rows: Iterable<{ week_start: string; tool: string | null; usd: string }>,
): UsageSurfaceWeeklyCell[] {
  const byWeekLane = new Map<string, number>()
  for (const r of rows) {
    const k = `${r.week_start} ${toolToVendor(r.tool)}`
    byWeekLane.set(k, (byWeekLane.get(k) ?? 0) + Number(r.usd))
  }
  return [...byWeekLane.entries()]
    .map(([k, usd]) => {
      const [weekStart, lane] = k.split(' ') as [string, string]
      return { weekStart, lane, usd }
    })
    .sort(
      (a, b) =>
        (a.weekStart < b.weekStart ? -1 : a.weekStart > b.weekStart ? 1 : 0) ||
        (WEEKLY_LANE_ORDER.get(a.lane) ?? 99) - (WEEKLY_LANE_ORDER.get(b.lane) ?? 99),
    )
}


export interface DriverBreakdownRaw {
  key: string | null
  label: string | null
  tool: string | null
  provenance: string | null
  value: string
}

export interface FoldedDriverAggregate {
  label: string | null
  total: number
  bySurface: Map<Vendor, number>
  byProvenance: Map<string, number>
}

export function foldDriverBreakdown(
  raws: Iterable<DriverBreakdownRaw>,
): Map<string, FoldedDriverAggregate> {
  const byKey = new Map<string, FoldedDriverAggregate>()
  for (const r of raws) {
    const k = r.key ?? ''
    let agg = byKey.get(k)
    if (!agg) {
      agg = { label: r.label, total: 0, bySurface: new Map(), byProvenance: new Map() }
      byKey.set(k, agg)
    }
    const usd = Number(r.value)
    agg.total += usd
    if (!agg.label && r.label) agg.label = r.label
    const lane = toolToVendor(r.tool)
    agg.bySurface.set(lane, (agg.bySurface.get(lane) ?? 0) + usd)
    if (r.provenance) {
      agg.byProvenance.set(r.provenance, (agg.byProvenance.get(r.provenance) ?? 0) + usd)
    }
  }
  return byKey
}

const SURFACE_LANE_ORDER = new Map<string, number>(VENDOR_LANES.map((l, i) => [l, i]))

export function driverSurfaceBreakdown(
  bySurface: ReadonlyMap<Vendor, number>,
): DriverSurfaceAmount[] {
  return [...bySurface.entries()]
    .filter(([, usd]) => usd !== 0)
    .sort(([a], [b]) => (SURFACE_LANE_ORDER.get(a) ?? 99) - (SURFACE_LANE_ORDER.get(b) ?? 99))
    .map(([lane, usd]) => ({ lane, label: VENDOR_LABELS[lane], usd }))
}

export function driverProvenanceBreakdown(
  byProvenance: ReadonlyMap<string, number>,
): DriverProvenanceAmount[] {
  return USAGE_PROVENANCE_VALUES.filter(
    (p) => (byProvenance.get(p) ?? 0) !== 0,
  ).map((p) => ({ provenance: p, usd: byProvenance.get(p)! }))
}

export function isPooledSurfaceOnly(bySurface: ReadonlyMap<Vendor, number>): boolean {
  let total = 0
  for (const [lane, usd] of bySurface) {
    if (usd === 0) continue
    total += usd
    if (!GITHUB_USAGE_LANE_IDS.includes(lane)) return false
  }
  return total > 0
}


export function driverProvenanceCsvCells(row: {
  provenanceBreakdown?: DriverProvenanceAmount[]
}): string[] {
  if (!row.provenanceBreakdown) return USAGE_PROVENANCE_VALUES.map(() => '')
  const byProvenance = new Map(row.provenanceBreakdown.map((p) => [p.provenance, p.usd]))
  return USAGE_PROVENANCE_VALUES.map((p) => (byProvenance.get(p) ?? 0).toFixed(2))
}

// why(invariant): appended after the existing columns so a reader that takes columns by position keeps working; blank on every row that is not a project.
export const DRIVER_PROJECT_CSV_COLUMNS = 'wbs_code,project_type'

export function driverProjectCsvCells(row: { dims?: Record<string, string | null> }): string {
  return `${csvEscape(row.dims?.wbs_code ?? '')},${csvEscape(row.dims?.project_type ?? '')}`
}

export function driverSurfaceMixCsvCell(row: { surfaceBreakdown?: DriverSurfaceAmount[] }): string {
  if (!row.surfaceBreakdown?.length) return ''
  return row.surfaceBreakdown.map((s) => `${s.lane}:${s.usd.toFixed(2)}`).join(';')
}


function armUsd(n: number): string {
  return n.toFixed(2)
}

export function driverArmCsvLines(
  billedLane: BilledLaneMeta | undefined,
  coverage?: ChargebackCoverage,
): string[] {
  const lines: string[] = []
  if (coverage) {
    lines.push('')
    lines.push(
      `# chargeback_providers=${coverage.providers.join('+') || 'none'}`,
      ...coverage.gaps.map((g) => `# gap · ${g.provider ?? 'all providers'} · ${g.reason}`),
    )
  }
  if (!billedLane) return lines
  lines.push('')
  lines.push('provider,measure,source,availability,arm_total_usd,driver,spend_usd')
  for (const arm of billedLane.arms) {
    const stem = `${csvEscape(arm.provider)},${csvEscape(arm.measure)},${csvEscape(arm.source)},${csvEscape(arm.availability)},${armUsd(arm.totalUsd)}`
    if (arm.rows.length === 0) {
      lines.push(`${stem},,`)
      continue
    }
    for (const r of arm.rows) lines.push(`${stem},${csvEscape(r.label)},${armUsd(r.usd)}`)
  }
  return lines
}
