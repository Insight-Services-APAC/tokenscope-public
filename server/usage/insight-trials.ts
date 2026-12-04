import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { classifyQuerySource } from '../../shared/usage/query-source'
import {
  addUtcDays,
  settledDaysSince,
  trialTitle,
  trialVerdict,
  TRIAL_DAYS,
  TRIAL_MAX_DAYS,
  type InsightTrial,
  type TrialMeasure,
} from '../../shared/usage/insight-trial'
import { fetchInsightCellsFromWindow } from './consumption'
import {
  cheaperModelPriceRatio,
  isOwnConversation,
  resolveTier,
  type CatalogEntry,
  type InsightCell,
  type RateLineLite,
  type SignalCell,
} from './insights'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface DaySignalCell extends SignalCell {
  day: string
}

export interface TrialRow {
  finding_id: string
  started_on: string
}

interface Measured extends Omit<TrialMeasure, 'before' | 'after'> {
  value: number
  savingPerUnit: number | null
  refModel?: string
}

type Measurer = (
  cells: InsightCell[],
  signals: SignalCell[],
  catalog: CatalogEntry[],
  lines: RateLineLite[],
  refModel?: string,
) => Measured | null

function frontierShare(label: string, keep: (c: InsightCell) => boolean): Measurer {
  return (cells, _s, catalog, lines, refModel) => {
    let classified = 0
    let frontier = 0
    let topModel = ''
    let topCost = 0
    const byModel = new Map<string, number>()
    for (const c of cells) {
      if (!keep(c)) continue
      const tier = resolveTier(c.model, catalog)
      if (!tier) continue
      classified += c.cost_usd
      if (tier !== 'frontier') continue
      frontier += c.cost_usd
      const m = (byModel.get(c.model) ?? 0) + c.cost_usd
      byModel.set(c.model, m)
      if (m > topCost) { topCost = m; topModel = c.model }
    }
    if (classified <= 0) return null
    // why(invariant): the saving is priced from the frontier model the person used before the trial, which is the one they moved away from, so it matches the insight's own basis.
    const ref = refModel ?? topModel
    const { ratio } = cheaperModelPriceRatio(lines, ref)
    return { label, unit: 'share', better: 'down', value: frontier / classified, savingPerUnit: classified * (1 - ratio), refModel: ref }
  }
}

function costShare(label: string, keep: (c: InsightCell) => boolean, part: (c: InsightCell) => boolean): Measurer {
  return (cells) => {
    let base = 0
    let partCost = 0
    for (const c of cells) {
      if (!keep(c)) continue
      base += c.cost_usd
      if (part(c)) partCost += c.cost_usd
    }
    if (base <= 0) return null
    return { label, unit: 'share', better: 'down', value: partCost / base, savingPerUnit: base }
  }
}

function signalAverage(label: string, name: string, unit: TrialMeasure['unit'], divisor = 1): Measurer {
  return (_c, signals) => {
    let count = 0
    let sum = 0
    for (const s of signals) {
      if (s.signal_name !== name) continue
      count += s.sample_count
      sum += s.sum_value
    }
    if (count <= 0) return null
    return { label, unit, better: 'down', value: sum / count / divisor, savingPerUnit: null }
  }
}

const topModelShare: Measurer = (cells) => {
  const byModel = new Map<string, number>()
  let total = 0
  for (const c of cells) {
    byModel.set(c.model, (byModel.get(c.model) ?? 0) + c.cost_usd)
    total += c.cost_usd
  }
  if (total <= 0) return null
  const top = Math.max(...byModel.values())
  return { label: 'Spend on your most-used model', unit: 'share', better: 'down', value: top / total, savingPerUnit: null }
}

const cacheReuse: Measurer = (cells) => {
  let input = 0
  let read = 0
  let inputCost = 0
  let readCost = 0
  for (const c of cells) {
    if (c.token_type === 'input') { input += c.tokens; inputCost += c.cost_usd }
    else if (c.token_type === 'cache-read') { read += c.tokens; readCost += c.cost_usd }
  }
  const prompt = input + read
  if (prompt <= 0) return null
  const inputRate = input > 0 ? inputCost / input : 0
  const readRate = read > 0 ? readCost / read : 0
  const perToken = inputRate > readRate ? inputRate - readRate : 0
  return { label: 'Context read from cache', unit: 'share', better: 'up', value: read / prompt, savingPerUnit: prompt * perToken }
}

const isMain = (c: InsightCell) => classifyQuerySource(c.query_source) === 'main'
const isOwnTurn = (c: InsightCell) => isOwnConversation(c.query_source)
const isSubagent = (c: InsightCell) => (c.query_source ?? '').trim().toLowerCase().startsWith('agent:')
const known = (c: InsightCell) => classifyQuerySource(c.query_source) !== 'unknown'
const every = () => true

// why(invariant): each trial reads the one habit its insight is about, so the before and after compare like with like and a busier fortnight never reads as a worse habit.
const MEASURERS: Record<string, Measurer> = {
  'frontier-overreliance': frontierShare('Spend on frontier models', every),
  'model-concentration': topModelShare,
  'subagents-on-frontier': frontierShare('Subagent spend on frontier models', isSubagent),
  'cache-hit-starvation': cacheReuse,
  'cache-write-churn': costShare('Spend on writing cache', every, (c) => c.token_type === 'cache-write'),
  'aux-overhead': costShare('Spend on background work', known, (c) => !isMain(c)),
  'thinking-on-routine-work': costShare("Conversation spend on the model's output", isOwnTurn, (c) => c.token_type === 'output'),
  'context-saturation': signalAverage('Context window used, on average', 'ctx_pct', 'share', 100),
  'tool-surface-bloat': signalAverage('Tools offered per request', 'tool_count', 'count'),
  'turn-churn': signalAverage('Turns per task', 'turn_count', 'count'),
}

export const TRIAL_FINDING_IDS = Object.keys(MEASURERS)

const minDay = (a: string, b: string) => (a < b ? a : b)

// why(invariant): a trial compares its first 28 days at most, so a long-running one settles on a fixed answer and its read stays bounded.
export function trialWindows(startedOn: string, settledThrough: string): {
  before: { from: string; to: string }
  after: { from: string; to: string }
} {
  return {
    before: { from: addUtcDays(startedOn, -TRIAL_DAYS), to: startedOn },
    after: { from: startedOn, to: minDay(addUtcDays(settledThrough, 1), addUtcDays(startedOn, TRIAL_MAX_DAYS)) },
  }
}

const inDays = (day: string, w: { from: string; to: string }) => day >= w.from && day < w.to

function signalTotals(cells: DaySignalCell[]): SignalCell[] {
  const by = new Map<string, SignalCell>()
  for (const c of cells) {
    const k = `${c.tool}\u0000${c.signal_name}`
    const prev = by.get(k)
    if (!prev) by.set(k, { tool: c.tool, signal_name: c.signal_name, sample_count: c.sample_count, sum_value: c.sum_value, min_value: c.min_value, max_value: c.max_value })
    else {
      prev.sample_count += c.sample_count
      prev.sum_value += c.sum_value
      prev.min_value = Math.min(prev.min_value, c.min_value)
      prev.max_value = Math.max(prev.max_value, c.max_value)
    }
  }
  return [...by.values()]
}

const usd = (n: number) => n.toFixed(2)

export function buildTrial(
  row: TrialRow,
  settledThrough: string,
  cells: InsightCell[],
  signals: DaySignalCell[],
  catalog: CatalogEntry[],
  lines: RateLineLite[],
): InsightTrial {
  const settledDays = settledDaysSince(row.started_on, settledThrough)
  const ready = settledDays >= TRIAL_DAYS
  const base = { finding_id: row.finding_id, title: trialTitle(row.finding_id), started_on: row.started_on, settled_days: settledDays, ready }
  const measure = MEASURERS[row.finding_id]
  if (!ready || !measure) return { ...base, measure: null, verdict: null, saved_usd: null }
  const w = trialWindows(row.started_on, settledThrough)
  const pick = (win: { from: string; to: string }, refModel?: string) =>
    measure(
      cells.filter((c) => inDays(c.day, win)),
      signalTotals(signals.filter((s) => inDays(s.day, win))),
      catalog,
      lines,
      refModel,
    )
  const before = pick(w.before)
  const after = before ? pick(w.after, before.refModel) : null
  if (!before || !after) return { ...base, measure: null, verdict: null, saved_usd: null }
  const m: TrialMeasure = { label: after.label, unit: after.unit, better: after.better, before: before.value, after: after.value }
  const verdict = trialVerdict(m)
  const gain = m.better === 'down' ? m.before - m.after : m.after - m.before
  const saved = verdict === 'working' && after.savingPerUnit != null ? gain * after.savingPerUnit : null
  return { ...base, measure: m, verdict, saved_usd: saved != null && saved >= 0.005 ? usd(saved) : null }
}

interface DaySignalRow extends Record<string, unknown> {
  day: string
  tool: string
  signal_name: string
  sample_count: string
  sum_value: string
  min_value: string
  max_value: string
}

// why(rls): teammate_id is filtered explicitly so the read stays scoped on the owner connection, where RLS is bypassed
export async function fetchSignalCellsByDay(
  tx: Tx,
  teammateId: string,
  window: { startIso: string; endIso: string },
): Promise<DaySignalCell[]> {
  const rows = await tx.execute<DaySignalRow>(sql`
    SELECT (ts_event AT TIME ZONE 'UTC')::date::text AS day, tool, signal_name,
           COUNT(*)::text AS sample_count, SUM(value)::text AS sum_value,
           MIN(value)::text AS min_value, MAX(value)::text AS max_value
    FROM usage_signal_record
    WHERE teammate_id = ${teammateId}::uuid
      AND ts_event >= ${window.startIso}::timestamptz
      AND ts_event <  ${window.endIso}::timestamptz
    GROUP BY 1, tool, signal_name
  `)
  return [...rows].map((r) => ({
    day: r.day,
    tool: r.tool,
    signal_name: r.signal_name,
    sample_count: Number(r.sample_count),
    sum_value: Number(r.sum_value),
    min_value: Number(r.min_value),
    max_value: Number(r.max_value),
  }))
}

export async function buildTrials(
  tx: Tx,
  teammateId: string,
  rows: TrialRow[],
  settledThrough: string,
  catalog: CatalogEntry[],
  lines: RateLineLite[],
): Promise<InsightTrial[]> {
  if (!rows.length) return []
  const ready = rows.filter((r) => settledDaysSince(r.started_on, settledThrough) >= TRIAL_DAYS)
  if (!ready.length) return rows.map((r) => buildTrial(r, settledThrough, [], [], catalog, lines))
  const earliest = ready.reduce((a, r) => (r.started_on < a ? r.started_on : a), ready[0]!.started_on)
  const latestEnd = ready.reduce((a, r) => { const e = trialWindows(r.started_on, settledThrough).after.to; return e > a ? e : a }, '')
  const window = { startIso: `${addUtcDays(earliest, -TRIAL_DAYS)}T00:00:00.000Z`, endIso: `${latestEnd}T00:00:00.000Z` }
  const [cells, signals] = await Promise.all([
    fetchInsightCellsFromWindow(tx, teammateId, window),
    fetchSignalCellsByDay(tx, teammateId, window),
  ])
  return rows.map((r) => buildTrial(r, settledThrough, cells, signals, catalog, lines))
}
