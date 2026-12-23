import { sql } from 'drizzle-orm'
import { aiToolClassOf, type AiToolClass } from '../../../shared/usage/me-ai-budget'
import { modelDriverKey, modelDriverLabel } from '../../../shared/reports/model-attribution'
import { m365CreditsSql, m365UnpricedCreditsSql } from '../m365-lane'
import { byUsdDesc, foldGroups, isPartialDay, leavesOutUnpriced, readFloor, readGroups, type RawGroup, type SpendTx } from './core'
import type { SpendQuery, SpendResult, SpendRow } from './types'

const DAY = sql`(u.ts_event AT TIME ZONE 'UTC')::date::text`
const CREDITS = m365CreditsSql()
const UNPRICED_CREDITS = m365UnpricedCreditsSql(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)

// why(invariant): `credits` are only the credits a source bills by (no other source's), and `unpricedCredits` the part of them with no price.
export interface SpendPart extends SpendRow {
  credits: number
  unpricedCredits: number
  unpriced: boolean
}

export interface SpendTool extends SpendPart {
  tool: AiToolClass
  names: string[]
  models: SpendPart[]
  days: SpendPart[]
}

export interface SpendByToolResult extends SpendResult<SpendTool> {
  totalUsd: number
  days: SpendRow[]
  models: SpendRow[]
  series: SpendRow[]
}

const modelPick = (g: RawGroup) => ({
  key: modelDriverKey(g.model, g.provenance, g.reason),
  label: g.modelLabel ?? modelDriverLabel(g.model, g.provenance, g.reason),
  dims: { model: g.model },
})
const dayPick = (g: RawGroup) => ({ key: g.dims.day!, label: g.dims.day!, dims: { day: g.dims.day } })
const seriesPick = (g: RawGroup) => {
  const { label } = modelPick(g)
  return { key: `${g.dims.day}\u0000${label}`, label, dims: { day: g.dims.day, model: label } }
}
const toolPick = (g: RawGroup) => ({ key: aiToolClassOf(g.dims.tool!), label: aiToolClassOf(g.dims.tool!) })

// why(invariant): the finer groups are added in floats, so each sum is snapped to nine places: a total then rounds to the same cent as the coarser read it replaces.
const snap = (rows: SpendRow[]): SpendRow[] => rows.map((r) => Object.assign(r, { usd: Math.round(r.usd * 1e9) / 1e9 }))

function parts(raw: readonly RawGroup[], pick: (g: RawGroup) => { key: string; label: string; dims?: SpendRow['dims'] }): SpendPart[] {
  const credits = new Map<string, { all: number; unpriced: number }>()
  for (const g of raw) {
    const key = pick(g).key
    const c = credits.get(key) ?? { all: 0, unpriced: 0 }
    credits.set(key, { all: c.all + Number(g.agg.credits ?? 0), unpriced: c.unpriced + Number(g.agg.unpriced_credits ?? 0) })
  }
  return snap(foldGroups(raw, pick)).map((r) => {
    const c = credits.get(r.key)!
    return { ...r, credits: c.all, unpricedCredits: c.unpriced, unpriced: leavesOutUnpriced(r) || c.unpriced > 0 }
  })
}

type ToolRead = Pick<SpendQuery, 'window' | 'clock' | 'archivedThrough'> & { raw: readonly RawGroup[] }

const readRaw = (tx: SpendTx, q: SpendQuery): Promise<RawGroup[]> =>
  readGroups(tx, q, { tool: sql`u.tool`, day: DAY }, 'model', sql`TRUE`, {}, {}, null, { credits: CREDITS, unpriced_credits: UNPRICED_CREDITS })

async function resultOf(tx: SpendTx, { raw, window, clock, archivedThrough }: ToolRead): Promise<SpendByToolResult> {
  const floor = await readFloor(tx, window, archivedThrough)
  const rows: SpendTool[] = parts(raw, toolPick).map((t) => {
    const own = raw.filter((g) => aiToolClassOf(g.dims.tool!) === t.key)
    const days = parts(own, dayPick).sort((a, b) => b.key.localeCompare(a.key))
    for (const d of days) if (isPartialDay(d.key, clock)) d.partial = true
    return {
      ...t,
      tool: t.key as AiToolClass,
      names: [...new Set(own.map((g) => g.dims.tool!))].sort(),
      days,
      models: parts(own, modelPick).sort(byUsdDesc),
    }
  })
  const days = snap(foldGroups(raw, dayPick)).sort((a, b) => a.key.localeCompare(b.key))
  return {
    rows: rows.sort(byUsdDesc),
    floor,
    days,
    models: snap(foldGroups(raw, modelPick)).sort(byUsdDesc),
    series: snap(foldGroups(raw, seriesPick)).sort((a, b) => a.dims.day!.localeCompare(b.dims.day!) || a.label.localeCompare(b.label)),
    totalUsd: days.reduce((a, d) => a + d.usd, 0),
  }
}

// why(perf): one statement grouped by tool, day and model gives every tool's amount, its days and models, and the window's days and models.
export async function spendByTool(tx: SpendTx, q: SpendQuery): Promise<SpendByToolResult> {
  const [raw] = await Promise.all([readRaw(tx, q), q.archivedThrough])
  return resultOf(tx, { ...q, raw })
}

const midnight = (iso: string): boolean => /T00:00:00(\.0+)?Z$/.test(iso)

// why(perf): two windows of one person that end at the same instant are one read of the wider one, cut by UTC day, so a busy day's live rows are scanned once.
// why(invariant): only whole-day starts may be cut this way, and both windows must come from the same basis (both settled from the rollup, or both live); anything else is read apart.
export async function spendByToolOverTwo(
  tx: SpendTx,
  a: SpendQuery,
  b: SpendQuery,
): Promise<[SpendByToolResult, SpendByToolResult]> {
  const shared =
    a.scope.teammateId !== undefined &&
    a.scope.teammateId === b.scope.teammateId &&
    a.window.endIso === b.window.endIso &&
    midnight(a.window.startIso) &&
    midnight(b.window.startIso) &&
    !!a.scope.gate === !!b.scope.gate
  if (!shared) return Promise.all([spendByTool(tx, a), spendByTool(tx, b)])
  const [raw] = await Promise.all([readRaw(tx, a.window.startIso <= b.window.startIso ? a : b), a.archivedThrough])
  const cut = (q: SpendQuery) =>
    resultOf(tx, { ...q, raw: raw.filter((g) => g.dims.day! >= q.window.startIso.slice(0, 10)) })
  return Promise.all([cut(a), cut(b)])
}
