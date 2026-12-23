import { z } from 'zod'
import { PRACTICE_HABITS, PRACTICE_TOOLS, type PracticeHabit, type PracticeTool } from '../../shared/finops/practice'
import { capabilityOf } from '../../shared/usage/provider-capabilities'
import {
  THRESHOLDS,
  detectFindings,
  isOwnConversation,
  isSubagentWork,
  laneTotals,
  outputHeavyCandidate,
  resolveTier,
  signalStat,
  type CatalogEntry,
  type InsightCell,
  type SignalCell,
} from '../usage/insights'
import type { PersonHabitUse } from '../usage/spend'

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const Count = z.number().int().nonnegative()
const HabitPoint = z.object({ judged: Count, showing: Count, first: Day.nullable() })

const ToolPoint = z.object({
  active: Count,
  anyUse: Count,
  promptPeople: Count,
  promptTokens: z.number(),
  cacheReadTokens: z.number(),
  first: Day.nullable(),
  habits: z.record(z.enum(PRACTICE_HABITS), HabitPoint),
})
const RegionPoint = z.object({
  people: Count,
  spendUsd: z.number(),
  activeDays: Count,
  classifiedUsd: z.number(),
  frontierUsd: z.number(),
  classifiedPeople: Count,
  unpricedPeople: Count,
  tools: z.record(z.enum(PRACTICE_TOOLS), ToolPoint),
})
const PracticePointBody = z.object({ regions: z.record(z.string(), RegionPoint) })

export type RegionPoint = z.infer<typeof RegionPoint>
export type PracticePoint = z.infer<typeof PracticePointBody>

// why(invariant): the stored body is jsonb a worker wrote; the page and the worker read it only through this contract, so a body that does not hold all of it is worked out again and never read as zeros.
export function readPracticePoint(body: unknown): PracticePoint | null {
  const parsed = PracticePointBody.safeParse(body)
  return parsed.success ? parsed.data : null
}

const byKey = <K extends string, V>(keys: readonly K[], value: (k: K) => V) =>
  Object.fromEntries(keys.map((k) => [k, value(k)])) as Record<K, V>

export const NO_REGION = 'none'

export function emptyRegion(): RegionPoint {
  return {
    people: 0,
    spendUsd: 0,
    activeDays: 0,
    classifiedUsd: 0,
    frontierUsd: 0,
    classifiedPeople: 0,
    unpricedPeople: 0,
    tools: byKey(PRACTICE_TOOLS, () => ({
      active: 0,
      anyUse: 0,
      promptPeople: 0,
      promptTokens: 0,
      cacheReadTokens: 0,
      first: null,
      habits: byKey(PRACTICE_HABITS, () => ({ judged: 0, showing: 0, first: null })),
    })),
  }
}

export function emptyPoint(): PracticePoint {
  return { regions: {} }
}

export function regionOf(point: PracticePoint, regionId: string | null): RegionPoint {
  const key = regionId ?? NO_REGION
  return (point.regions[key] ??= emptyRegion())
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0)
const spendOf = (cells: readonly InsightCell[]) => sum(cells.map((c) => c.cost_usd))

interface HabitRule {
  dollars?: true
  finding: string | null
  judged: (cells: InsightCell[], signals: SignalCell[], catalog: CatalogEntry[]) => boolean
  shows?: (cells: InsightCell[]) => boolean
  evidence: { cell: (c: InsightCell) => boolean } | { signals: readonly string[] }
}

const enoughSamples = (signals: SignalCell[], name: string) =>
  (signalStat(signals, name)?.count ?? 0) >= THRESHOLDS.SIGNAL_MIN_SAMPLES

// why(invariant): a person is judged on a habit only past the minimum its detector itself needs, so a person the detector would pass over for too little use never counts as someone without the habit.
// why(invariant): a rule marked dollars compares amounts of money, so nobody with unpriced usage in the tool is judged on it: a floor never decides who has a habit.
// why(invariant): output-heavy is the plain output share its row names; the thinking detector's further tests (short tasks, above its peers) answer another question.
export const HABIT_RULES: Readonly<Record<PracticeHabit, HabitRule>> = {
  'model-routing': {
    finding: 'frontier-overreliance',
    dollars: true,
    judged: (cells, _signals, catalog) => {
      const total = spendOf(cells)
      const classified = spendOf(cells.filter((c) => resolveTier(c.model, catalog)))
      return total >= THRESHOLDS.FRONTIER_MIN_SPEND_USD && classified / total >= THRESHOLDS.FRONTIER_MIN_CLASSIFIED_RATIO
    },
    evidence: { cell: () => true },
  },
  'subagent-model': {
    finding: 'subagents-on-frontier',
    dollars: true,
    judged: (cells, _signals, catalog) =>
      spendOf(cells.filter((c) => isSubagentWork(c.query_source) && resolveTier(c.model, catalog))) >= THRESHOLDS.SUBAGENT_MIN_SPEND_USD,
    evidence: { cell: (c) => isSubagentWork(c.query_source) },
  },
  'context-full': {
    finding: 'context-saturation',
    judged: (_cells, signals) => enoughSamples(signals, 'ctx_pct'),
    evidence: { signals: ['ctx_pct'] },
  },
  'cache-churn': {
    finding: 'cache-write-churn',
    judged: (cells) => {
      const t = laneTotals(cells)
      return t.cacheRead + t.cacheWrite >= THRESHOLDS.CACHE_CHURN_MIN_CACHE_TOKENS
    },
    evidence: { cell: (c) => c.token_type === 'cache-write' },
  },
  'cache-reuse': {
    finding: 'cache-hit-starvation',
    judged: (cells) => {
      const t = laneTotals(cells)
      return t.input + t.cacheRead >= THRESHOLDS.CACHE_HIT_MIN_PROMPT_TOKENS
    },
    evidence: { cell: () => true },
  },
  'output-heavy': {
    finding: null,
    dollars: true,
    judged: (cells) => spendOf(cells.filter((c) => isOwnConversation(c.query_source))) >= THRESHOLDS.OUTPUT_HEAVY_MIN_SPEND_USD,
    shows: outputHeavyCandidate,
    evidence: { cell: (c) => isOwnConversation(c.query_source) },
  },
  'tool-surface': {
    finding: 'tool-surface-bloat',
    judged: (_cells, signals) => enoughSamples(signals, 'tool_count') || enoughSamples(signals, 'mcp_count'),
    evidence: { signals: ['tool_count', 'mcp_count'] },
  },
  'long-tasks': {
    finding: 'turn-churn',
    judged: (_cells, signals) => enoughSamples(signals, 'turn_count'),
    evidence: { signals: ['turn_count'] },
  },
}

export const earliest = (days: readonly (string | null)[]): string | null =>
  days.reduce<string | null>((min, d) => (d !== null && (min === null || d < min) ? d : min), null)

export function addPerson(point: PracticePoint, regionId: string | null, use: PersonHabitUse, catalog: CatalogEntry[]): void {
  if (!use.activeDays) return
  const region = regionOf(point, regionId)
  region.people += 1
  region.activeDays += use.activeDays
  if (use.unpricedTools.length) region.unpricedPeople += 1
  let classified = false
  for (const c of use.cells) {
    region.spendUsd += c.cost_usd
    const tier = resolveTier(c.model, catalog)
    if (!tier) continue
    classified ||= c.cost_usd > 0
    region.classifiedUsd += c.cost_usd
    if (tier === 'frontier') region.frontierUsd += c.cost_usd
  }
  if (classified) region.classifiedPeople += 1
  for (const tool of PRACTICE_TOOLS) addToolUse(region, tool, use, catalog)
}

function addToolUse(region: RegionPoint, tool: PracticeTool, use: PersonHabitUse, catalog: CatalogEntry[]): void {
  const names = capabilityOf(tool).tools
  const cells = use.cells.filter((c) => names.includes(c.tool))
  const unpriced = use.unpricedTools.some((t) => names.includes(t))
  if (!cells.length && !unpriced) return
  const signals = use.signals.filter((s) => names.includes(s.tool))
  const at = region.tools[tool]
  const lanes = laneTotals(cells)
  const promptTokens = lanes.input + lanes.cacheRead + lanes.cacheWrite
  at.active += 1
  if (promptTokens > 0) at.promptPeople += 1
  at.promptTokens += promptTokens
  at.cacheReadTokens += lanes.cacheRead
  at.first = earliest([at.first, ...cells.map((c) => c.firstDay)])
  const found = new Set(detectFindings(cells, catalog, [], signals).map((f) => f.id))
  for (const habit of PRACTICE_HABITS) {
    const rule = HABIT_RULES[habit]
    const seen =
      'cell' in rule.evidence
        ? cells.filter(rule.evidence.cell).map((c) => c.firstDay)
        : signals.filter((s) => (rule.evidence as { signals: readonly string[] }).signals.includes(s.signal_name)).map((s) => s.firstDay)
    at.habits[habit].first = earliest([at.habits[habit].first, ...seen])
    if (rule.dollars && unpriced) continue
    if (!rule.judged(cells, signals, catalog)) continue
    at.habits[habit].judged += 1
    if (rule.finding ? found.has(rule.finding) : rule.shows?.(cells)) at.habits[habit].showing += 1
  }
}

export function sumRegions(point: PracticePoint, regionId: string | null): RegionPoint {
  if (regionId !== null) return point.regions[regionId] ?? emptyRegion()
  const total = emptyRegion()
  for (const r of Object.values(point.regions)) {
    total.people += r.people
    total.spendUsd += r.spendUsd
    total.activeDays += r.activeDays
    total.classifiedUsd += r.classifiedUsd
    total.frontierUsd += r.frontierUsd
    total.classifiedPeople += r.classifiedPeople
    total.unpricedPeople += r.unpricedPeople
    for (const tool of PRACTICE_TOOLS) {
      const to = total.tools[tool]
      const from = r.tools[tool]
      to.active += from.active
      to.anyUse += from.anyUse
      to.promptPeople += from.promptPeople
      to.promptTokens += from.promptTokens
      to.cacheReadTokens += from.cacheReadTokens
      to.first = earliest([to.first, from.first])
      for (const habit of PRACTICE_HABITS) {
        to.habits[habit].judged += from.habits[habit].judged
        to.habits[habit].showing += from.habits[habit].showing
        to.habits[habit].first = earliest([to.habits[habit].first, from.habits[habit].first])
      }
    }
  }
  return total
}
