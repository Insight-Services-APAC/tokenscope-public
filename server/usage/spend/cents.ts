import { allocateCents } from '../../../shared/usage/allocate-cents'
import { modelBucketNote } from '../../../shared/reports/model-attribution'
import type { DriverRow, SpendClass } from '../../../shared/reports/types'
import {
  PROVIDER_CAPABILITIES,
  isChargeableIn,
  type CopilotOrgMode,
  type ProviderCapability,
  type SourceKey,
} from '../../../shared/usage/provider-capabilities'
import type { ModelDaySpend, ProjectModelRow } from '../../../shared/schemas/usage'
import { UNKNOWN_GAP } from './core'
import type { SpendRow } from './types'
import { cmp, toInt, sumCents, toCents, partCents, partCentsNear, centsUsd } from '../../../shared/usage/cents'

export { sumCents, toCents, partCents, partCentsNear, centsUsd }

export interface CentsCell {
  teammateId: string
  day: string
  surface: string
  model: string
  usd: number
}

export function allocateHierarchy(
  cells: readonly CentsCell[],
  ledger: ReadonlyMap<string, number> = new Map(),
): Array<CentsCell & { cents: number }> {
  const byPd = new Map<string, Map<string, Map<string, number[]>>>()
  cells.forEach((c, i) => {
    const pd = `${c.teammateId}|${c.day}`
    const surfaces = byPd.get(pd) ?? new Map<string, Map<string, number[]>>()
    const models = surfaces.get(c.surface) ?? new Map<string, number[]>()
    models.set(c.model, [...(models.get(c.model) ?? []), i])
    surfaces.set(c.surface, models)
    byPd.set(pd, surfaces)
  })
  const cents = new Array<number>(cells.length).fill(0)
  for (const [pd, surfaces] of byPd) {
    const surfaceKeys = [...surfaces.keys()].sort(cmp)
    const sums = surfaceKeys.map((s) => [...surfaces.get(s)!.values()].flat().reduce((a, i) => a + cells[i]!.usd, 0))
    const total = ledger.get(pd) ?? sums.reduce((a, b) => a + b, 0)
    const surfaceCut = allocateCents(sums, total)
    surfaceKeys.forEach((s, si) => {
      const models = surfaces.get(s)!
      const modelKeys = [...models.keys()].sort(cmp)
      const parts = modelKeys.map((m) => models.get(m)!.reduce((a, i) => a + cells[i]!.usd, 0))
      const modelCut = allocateCents(parts, surfaceCut[si]!)
      modelKeys.forEach((m, mi) => {
        const idx = models.get(m)!
        const mc = toInt(modelCut[mi]!)
        const each = idx.map((i) => toInt(cells[i]!.usd))
        const rest = mc - each.reduce((a, b) => a + b, 0)
        idx.forEach((i, n) => (cents[i] = each[n]! + (n === 0 ? rest : 0)))
      })
    })
  }
  return cells.map((c, i) => ({ ...c, cents: cents[i]! }))
}

const reasonOf = (r: SpendRow): string | null => [...r.gaps].sort((a, b) => b.usd - a.usd)[0]?.reason ?? null

export function gapNote(row: SpendRow, caps: Readonly<Record<SourceKey, ProviderCapability>> = PROVIDER_CAPABILITIES): string | null {
  if (!row.key.startsWith('__')) return null
  const reason = reasonOf(row)
  if (reason === 'provider-day-grain') {
    const copy = row.sources.map((s) => caps[s].copy.dayGrainRemainder).find((c): c is string => !!c)
    if (copy) return copy
  }
  return modelBucketNote(row.key)
}

export function notChargeableNote(
  sources: readonly SourceKey[],
  mode: CopilotOrgMode | null,
  caps: Readonly<Record<SourceKey, ProviderCapability>> = PROVIDER_CAPABILITIES,
): string | null {
  if (sources.length === 0 || sources.some((s) => isChargeableIn(s, mode))) return null
  return sources.map((s) => caps[s].copy.notChargeable).find((c): c is string => !!c) ?? null
}

export function toDriverRows(
  rows: readonly SpendRow[],
  caps: Readonly<Record<SourceKey, ProviderCapability>> = PROVIDER_CAPABILITIES,
  opts: { denominatorUsd?: number; spendClass?: SpendClass } = {},
): DriverRow[] {
  const denominator = opts.denominatorUsd ?? rows.reduce((a, r) => a + r.usd, 0)
  return rows.map((r) => {
    const note = gapNote(r, caps)
    return {
      key: r.key,
      label: r.label,
      ...(note ? { note } : {}),
      usd: r.usd,
      sharePct: denominator > 0 ? r.usd / denominator : 0,
      spendClass: opts.spendClass ?? 'indicative',
      gap_reason: r.measured ? null : (reasonOf(r) ?? null),
      dims: Object.fromEntries(Object.entries(r.dims).map(([k, v]) => [k, v ?? null])),
    }
  })
}

const gapReasonOf = (r: SpendRow): string | null => {
  if (r.measured) return null
  const reason = reasonOf(r)
  return reason === UNKNOWN_GAP ? null : reason
}

// why(invariant): a model row for a page: the money rounded once, at the edge; a remainder keeps the reason it has and the note the capability table words for that reason.
export function toModelRows(
  rows: readonly SpendRow[],
  caps: Readonly<Record<SourceKey, ProviderCapability>> = PROVIDER_CAPABILITIES,
): ProjectModelRow[] {
  // why(invariant): the rows are cut against their own total, rounded once, so the lines shown add to the total shown (two $0.006 models show $0.01 and $0.00, not $0.02 against $0.01).
  const cut = toCents(rows, (r) => r.key).map((r) => (r.cents / 100).toFixed(2))
  return rows.map((r, i) => {
    const note = gapNote(r, caps)
    return {
      key: r.key,
      label: r.label,
      cost_usd: cut[i]!,
      tokens: r.tokens,
      gap_reason: gapReasonOf(r),
      ...(note ? { note } : {}),
    }
  })
}

// why(invariant): each day's rows are cut against that day's total, so a day's lines add to its total at the cent.
export function toSeriesRows(rows: readonly SpendRow[]): ModelDaySpend[] {
  const byDay = new Map<string, number[]>()
  rows.forEach((r, i) => byDay.set(r.dims.day ?? '', [...(byDay.get(r.dims.day ?? '') ?? []), i]))
  const cost = new Array<string>(rows.length)
  for (const idx of byDay.values()) {
    const cut = toCents(idx.map((i) => rows[i]!), (r) => r.label)
    idx.forEach((i, n) => (cost[i] = (cut[n]!.cents / 100).toFixed(2)))
  }
  return rows.map((r, i) => ({ day: r.dims.day ?? '', model: r.label, cost_usd: cost[i]! }))
}

export interface KindRow {
  activity: string | null
  costUsd: number
  tokens: number
  unpriced?: boolean
}

export function toKindRows(rows: readonly SpendRow[]): KindRow[] {
  return rows.map((r) => ({ activity: r.dims.activity ? r.label : null, costUsd: r.usd, tokens: r.tokens, ...(r.leavesOutPrice ? { unpriced: true } : {}) }))
}
