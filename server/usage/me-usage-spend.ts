import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import type { ModelSpend } from '../../shared/schemas/usage'
import type { AiToolClass } from '../../shared/usage/me-ai-budget'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import type { ByTool, ByToolAmount, ByToolModel, ByToolRow, ProjectToolModels, ToolDetail } from '../../shared/usage/by-tool'
import type { TeammateWindowDaily } from './me-usage-window'
import type { DaySpend, ModelDaySpend } from './consumption'
import type { RollupGate } from './rollup-gate'
import { archivedThroughOnce, centsUsd as dollars, partCents, spendByTool, spendByToolOverTwo, sumCents, toCents, type SpendByToolResult, type SpendPart, type SpendRow, type SpendTool, type SpendWindow } from './spend'
import type { ToolSessions } from './session-economics'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface ModelMixWire {
  rows: Array<{ key: string; label: string; cost_usd: string; tokens: number; gap_reason: string | null }>
  total_usd: string
}

// why(invariant): a remainder's key is `__base:reason`, and a remainder worth $0 keeps its reason there, since the row's own gap list only holds money.
const reasonOfKey = (key: string): string | null => (key.startsWith('__') && key.includes(':') ? key.slice(key.indexOf(':') + 1) : null)

function modelMixOf(rows: readonly SpendRow[], floor: boolean): ModelMixWire {
  const totalUsd = rows.reduce((a, r) => a + r.usd, 0)
  return {
    rows: partCents(rows, (r) => r.key, totalUsd, floor).map((r) => ({
      key: r.key,
      label: r.label,
      cost_usd: dollars(r.cents),
      tokens: r.tokens,
      gap_reason: r.dims.model ? null : reasonOfKey(r.key),
    })),
    total_usd: floor ? codexLowerBoundUsd(totalUsd).toFixed(2) : dollars(sumCents([totalUsd])),
  }
}

const amountOf = (p: SpendPart, cents: number): ByToolAmount => ({
  usd: dollars(cents),
  ...(p.unpriced ? { at_least_usd: codexLowerBoundUsd(p.usd).toFixed(2) } : {}),
  ...(!p.unpriced && cents === 0 && p.usd > 0 ? { under_cent: true as const } : {}),
  ...(p.credits > 0 ? { credits: p.credits } : {}),
  ...(p.unpricedCredits > 0 ? { unpriced_credits: p.unpricedCredits } : {}),
})

export interface MeByTool {
  byTool: ByTool
  daily: TeammateWindowDaily
  modelMix: ModelMixWire
}

const toolCents = (read: SpendByToolResult): Array<SpendTool & { cents: number }> =>
  partCents(read.rows, (r) => r.tool, read.totalUsd, read.rows.some((r) => r.unpriced))

const modelsOf = (t: SpendTool & { cents: number }): ByToolModel[] =>
  partCents(t.models, (m) => m.key, t.cents / 100, t.unpriced).map((m) => ({
    key: m.key,
    label: m.label,
    gap_reason: m.dims.model ? null : reasonOfKey(m.key),
    ...amountOf(m, m.cents),
  }))

// why(invariant): the project page cuts its tools as a firm list and floors only a tool that lacks a price itself, so the models of a priced tool are cut from the same cents.
export const toolModelsOf = (read: SpendByToolResult): ProjectToolModels['tools'] =>
  toCents(read.rows, (r) => r.tool).map((t) => ({ tool: t.tool, models: modelsOf(t) }))

const rowOf = (t: SpendTool & { cents: number }): ByToolRow => ({
  tool: t.tool,
  ...amountOf(t, t.cents),
  active_days: t.days.length,
})

// why(invariant): the page's total, its tools and the all-tool model mix come from one read, cut so tools add to the total to the cent.
function byToolOf(read: SpendByToolResult): MeByTool {
  const days = read.days.map((d) => ({ day: d.key, costUsd: d.usd, tokens: d.tokens }))
  return {
    byTool: { total_usd: dollars(sumCents([read.totalUsd])), tools: toolCents(read).map(rowOf) },
    daily: {
      days,
      totalUsd: read.totalUsd,
      tokens: days.reduce((a, d) => a + d.tokens, 0),
      activeDays: days.length,
      frontierDay: days.at(-1)?.day ?? null,
    },
    modelMix: modelMixOf(read.models, read.rows.some((t) => t.unpriced)),
  }
}

// why(invariant): the chart reads a rolling window of the request's own clock: the last N UTC days up to and including today, which is still filling.
// why(invariant): the chart draws `days` finished days and then today, so the read starts at the first day it draws.
export function chartWindow(clock: ServerClock, days: number): SpendWindow {
  return { startIso: `${shiftUtcDay(clock.settledThrough, -(days - 1))}T00:00:00.000Z`, endIso: clock.now }
}

export interface MeChart {
  series: DaySpend[]
  seriesByModel: ModelDaySpend[]
  byModel: ModelSpend[]
  windowUsd: string
  unpriced: boolean
}

// why(invariant): the daily total, the by-model series and the window's model totals are cut from one set of cents, a day's models adding to that day and the days to the window, so the chart, the legend and the headline beside it cannot disagree.
// why(invariant): a day with some usage unpriced is a floor, rounded down, as the opened day states it.
export function chartOf(read: SpendByToolResult): MeChart {
  const unpricedDays = new Set(read.rows.flatMap((t) => t.days.filter((d) => d.unpriced).map((d) => d.key)))
  const modelsByDay = new Map<string, SpendRow[]>()
  for (const r of read.series) {
    const day = r.dims.day!
    modelsByDay.set(day, [...(modelsByDay.get(day) ?? []), r])
  }
  const series: DaySpend[] = []
  const seriesByModel: ModelDaySpend[] = []
  const totals = new Map<string, { cents: number; tokens: number }>()
  let windowCents = 0
  for (const row of read.days) {
    const day = row.key
    const dayCents = sumCents([unpricedDays.has(day) ? codexLowerBoundUsd(row.usd) : row.usd])
    windowCents += dayCents
    series.push({ day, cost_usd: dollars(dayCents), tokens: row.tokens })
    for (const m of toCents(modelsByDay.get(day) ?? [], (r) => r.dims.model!, dayCents / 100)) {
      if (m.cents === 0) continue
      const model = m.dims.model!
      seriesByModel.push({ day, model, cost_usd: dollars(m.cents) })
      const t = totals.get(model) ?? { cents: 0, tokens: 0 }
      totals.set(model, { cents: t.cents + m.cents, tokens: t.tokens + m.tokens })
    }
  }
  const byModel = [...totals]
    .sort((a, b) => b[1].cents - a[1].cents || a[0].localeCompare(b[0]))
    .map(([model, t]) => ({ model, tokens: t.tokens, cost_usd: dollars(t.cents) }))
  return { series, seriesByModel, byModel, windowUsd: dollars(windowCents), unpriced: read.rows.some((t) => t.unpriced) }
}

interface MeRead {
  window: SpendWindow
  gate: RollupGate | null
}

// why(perf): the page's tools and the chart are the same person's rows over two windows, so they are one read whenever the windows allow it.
export async function meUsageSpend(
  tx: Tx,
  teammateId: string,
  page: MeRead,
  chart: MeRead,
  clock: ServerClock,
  archivedThrough?: PromiseLike<string | null>,
): Promise<MeByTool & { chart: MeChart }> {
  const query = (r: MeRead) => ({ scope: { teammateId, gate: r.gate }, window: r.window, clock, archivedThrough })
  const [pageRead, chartRead] = await spendByToolOverTwo(tx, query(page), query(chart))
  return { ...byToolOf(pageRead), chart: chartOf(chartRead) }
}

// why(invariant): the opened row is cut from the same read and the same cents as the closed one, so its models and its days each add to the amount the person clicked.
export async function meToolSpend(
  tx: Tx,
  teammateId: string,
  tool: AiToolClass,
  read: MeRead,
  clock: ServerClock,
  sessionsOf: (names: string[]) => Promise<ToolSessions | null>,
): Promise<Omit<ToolDetail, 'claude' | 'context_residency' | 'copilot'>> {
  const spend = await spendByTool(tx, { scope: { teammateId, gate: read.gate }, window: read.window, clock, archivedThrough: archivedThroughOnce(tx) })
  const t = toolCents(spend).find((r) => r.tool === tool)
  if (!t) return { tool, usd: '0.00', active_days: 0, sessions: null, median_usd: null, models: [], days: [] }
  const sessions = await sessionsOf(t.names)
  const byDay = new Map((sessions?.days ?? []).map((d) => [d.day, d]))
  return {
    ...rowOf(t),
    sessions: sessions?.sessions || null,
    // why(invariant): with some of the tool's usage unpriced, a session's sum can be short, so no typical cost is stated.
    median_usd: t.unpriced ? null : (sessions?.medianUsd ?? null),
    models: modelsOf(t),
    days: partCents(t.days, (d) => d.key, t.cents / 100, t.unpriced).map((d) => {
      const seen = byDay.get(d.key)
      return {
        day: d.key,
        ...(d.partial ? { partial: true as const } : {}),
        ...amountOf(d, d.cents),
        ...(t.unpriced ? { exact_usd: d.usd.toFixed(6) } : {}),
        ...(seen ? { sessions: seen.sessions, projects: seen.projects } : {}),
      }
    }),
  }
}
