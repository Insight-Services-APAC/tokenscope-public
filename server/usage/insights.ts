import { sql } from 'drizzle-orm'
import { PgTransaction } from 'drizzle-orm/pg-core'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { classifyQuerySource, MAIN_EXACT, MAIN_PREFIXES } from '../../shared/usage/query-source'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface InsightCell {
  day: string
  tool: string
  model: string
  token_type: string
  query_source: string | null
  tokens: number
  cost_usd: number
}

export interface CatalogEntry {
  model_pattern: string
  tier: 'frontier' | 'workhorse' | 'lightweight' | 'specialised'
  sort_order: number
}

export interface SignalCell {
  tool: string
  signal_name: string
  sample_count: number
  sum_value: number
  min_value: number
  max_value: number
}

export interface RateLineLite {
  unit: string
  model: string | null
  unit_qty: number
  unit_cost_usd: number
}

export type PracticeGroup = 'tool-mastery' | 'context-management' | 'session-hygiene'

export const FINDING_IDS = [
  'cache-hit-starvation',
  'cache-write-churn',
  'frontier-overreliance',
  'model-concentration',
  'aux-overhead',
  'tool-surface-bloat',
  'context-saturation',
  'turn-churn',
  'thinking-on-routine-work',
  'subagents-on-frontier',
] as const
export type FindingId = (typeof FINDING_IDS)[number]

export interface Finding {
  id: string
  severity: 'low' | 'medium'
  group: PracticeGroup
  headline: string
  evidence: Record<string, number | string | null>
  related_levers: string[]
  estimated_monthly_savings_usd: string | null
}

export const THRESHOLDS = {
  CACHE_HIT_MIN_RATIO: 0.25,
  CACHE_HIT_MIN_PROMPT_TOKENS: 2_000_000,
  CACHE_HIT_TARGET_RATIO: 0.5,
  CACHE_CHURN_WRITE_OVER_READ: 1.5,
  CACHE_CHURN_MIN_CACHE_TOKENS: 2_000_000,
  FRONTIER_MIN_SHARE: 0.8,
  FRONTIER_MIN_SPEND_USD: 50,
  FRONTIER_MIN_CLASSIFIED_RATIO: 0.5,
  CONCENTRATION_TOP_SHARE: 0.9,
  CONCENTRATION_MAX_DISTINCT: 2,
  CONCENTRATION_MIN_SPEND_USD: 50,
  AUX_MIN_TOKEN_SHARE: 0.15,
  AUX_MIN_TOKENS: 1_000_000,
  AUX_MIN_MAIN_TOKENS: 10_000,
  CONSERVATISM: 0.5,
  LIST_RATIO_FALLBACK: 0.2,
  MEDIUM_SEVERITY_MIN_USD: 10,
  MONTHLY_SCALE: 30 / 28,
  SIGNAL_MIN_SAMPLES: 20,
  TOOL_BLOAT_AVG_TOOLS: 30,
  TOOL_BLOAT_AVG_MCP: 6,
  CTX_SATURATION_MAX_PCT: 90,
  CTX_SATURATION_AVG_PCT: 60,
  TURN_CHURN_AVG: 8,
  OUTPUT_HEAVY_MIN_SHARE: 0.35,
  OUTPUT_HEAVY_BASELINE_SHARE: 0.2,
  OUTPUT_HEAVY_MIN_SPEND_USD: 50,
  OUTPUT_HEAVY_MAX_AVG_TURNS: 4,
  OUTPUT_COHORT_MIN_PEOPLE: 10,
  SUBAGENT_FRONTIER_MIN_SHARE: 0.5,
  SUBAGENT_MIN_SPEND_USD: 20,
} as const

const usd = (n: number) => n.toFixed(2)

export function resolveTier(model: string, catalog: CatalogEntry[]): CatalogEntry['tier'] | null {
  const id = model.toLowerCase()
  let best: CatalogEntry | null = null
  for (const entry of catalog) {
    if (!id.includes(entry.model_pattern.toLowerCase())) continue
    if (!best || entry.sort_order < best.sort_order) best = entry
  }
  return best?.tier ?? null
}

function ratePerToken(lines: RateLineLite[], unit: string, model: string): number | null {
  const candidates = lines.filter((l) => l.unit === unit && l.unit_qty > 0)
  const exact = candidates.find((l) => l.model === model)
  const line = exact ?? candidates.find((l) => l.model === null)
  if (!line) return null
  return line.unit_cost_usd / line.unit_qty
}

export function blendedCostPerTurn(lines: RateLineLite[], model: string): number | null {
  const input = ratePerToken(lines, 'input', model)
  const output = ratePerToken(lines, 'output', model)
  const cached = ratePerToken(lines, 'cache-read', model) ?? input
  if (input == null || output == null || cached == null) return null
  return 5000 * 0.6 * input + 5000 * 0.4 * cached + 1000 * output
}

// why(invariant): one definition of "what a workhorse-tier turn costs against a frontier turn", used by the personal finding and the unit forecast so the two quote the same ratio.
export function cheaperModelPriceRatio(lines: RateLineLite[], frontierModel: string): { ratio: number; method: string } {
  const frontierTurn = blendedCostPerTurn(lines, frontierModel)
  const workhorseTurn = blendedCostPerTurn(lines, 'claude-sonnet')
  if (frontierTurn != null && workhorseTurn != null && workhorseTurn < frontierTurn) {
    return { ratio: workhorseTurn / frontierTurn, method: 'blended $/turn ratio from rate card' }
  }
  return { ratio: THRESHOLDS.LIST_RATIO_FALLBACK, method: `list-ratio fallback (${THRESHOLDS.LIST_RATIO_FALLBACK})` }
}

export function compoundSavings(fractions: number[]): number {
  let multiplier = 1
  for (const s of fractions) {
    multiplier *= 1 - Math.min(1, Math.max(0, s))
  }
  return 1 - multiplier
}

interface LaneTotals {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  inputCost: number
  cacheReadCost: number
  cacheWriteCost: number
}

function laneTotals(cells: InsightCell[]): LaneTotals {
  const t: LaneTotals = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    inputCost: 0, cacheReadCost: 0, cacheWriteCost: 0,
  }
  for (const c of cells) {
    if (c.token_type === 'input') { t.input += c.tokens; t.inputCost += c.cost_usd }
    else if (c.token_type === 'output') t.output += c.tokens
    else if (c.token_type === 'cache-read') { t.cacheRead += c.tokens; t.cacheReadCost += c.cost_usd }
    else if (c.token_type === 'cache-write') { t.cacheWrite += c.tokens; t.cacheWriteCost += c.cost_usd }
  }
  return t
}

function severityFor(estimate: number | null): 'low' | 'medium' {
  return estimate !== null && estimate >= THRESHOLDS.MEDIUM_SEVERITY_MIN_USD ? 'medium' : 'low'
}

function detectCacheHitStarvation(cells: InsightCell[], lines: RateLineLite[], scale: number): Finding | null {
  const t = laneTotals(cells)
  const promptTokens = t.input + t.cacheRead
  if (promptTokens < THRESHOLDS.CACHE_HIT_MIN_PROMPT_TOKENS) return null
  const hit = t.cacheRead / promptTokens
  if (hit >= THRESHOLDS.CACHE_HIT_MIN_RATIO) return null

  const inputRate = ratePerToken(lines, 'input', '')
  const cacheRate = ratePerToken(lines, 'cache-read', '')
  let estimate: number | null = null
  let method = 'no-rates'
  if (inputRate != null && cacheRate != null && inputRate > cacheRate) {
    const movedTokens = (THRESHOLDS.CACHE_HIT_TARGET_RATIO - hit) * promptTokens
    estimate =
      movedTokens * (inputRate - cacheRate) * THRESHOLDS.CONSERVATISM * scale
    method = `moved-tokens × (input − cache-read rate) × ${THRESHOLDS.CONSERVATISM} conservatism, scaled 28d→month`
  }
  return {
    id: 'cache-hit-starvation',
    severity: severityFor(estimate),
    group: 'context-management',
    headline: `${Math.round(hit * 100)}% of your prompt volume came from cache over the last 28 days (typical healthy sessions sit well above ${Math.round(
      THRESHOLDS.CACHE_HIT_MIN_RATIO * 100,
    )}%). Long prompts are paying full price for context the model has already seen.`,
    evidence: {
      fresh_input_tokens: t.input,
      cache_read_tokens: t.cacheRead,
      prompt_total_tokens: promptTokens,
      cache_hit_ratio: Number(hit.toFixed(4)),
      threshold: THRESHOLDS.CACHE_HIT_MIN_RATIO,
      target_ratio: THRESHOLDS.CACHE_HIT_TARGET_RATIO,
      estimate_method: method,
    },
    related_levers: ['R2', 'R3'],
    estimated_monthly_savings_usd: estimate === null ? null : usd(estimate),
  }
}

function detectCacheWriteChurn(cells: InsightCell[], scale: number): Finding | null {
  const t = laneTotals(cells)
  const cacheTokens = t.cacheRead + t.cacheWrite
  if (cacheTokens < THRESHOLDS.CACHE_CHURN_MIN_CACHE_TOKENS) return null
  if (t.cacheWrite <= THRESHOLDS.CACHE_CHURN_WRITE_OVER_READ * t.cacheRead) return null

  const justified = t.cacheWrite > 0 ? Math.min(1, t.cacheRead / t.cacheWrite) : 1
  const estimate =
    t.cacheWriteCost * (1 - justified) * THRESHOLDS.CONSERVATISM * scale
  return {
    id: 'cache-write-churn',
    severity: severityFor(estimate),
    group: 'session-hygiene',
    headline: `You wrote ${Math.round(
      t.cacheWrite / 1_000_000,
    )}M tokens to cache but read back only ${Math.round(
      t.cacheRead / 1_000_000,
    )}M over the last 28 days, so you pay to cache context that is rarely re-used. Carrying context across unrelated tasks is the usual cause.`,
    evidence: {
      cache_write_tokens: t.cacheWrite,
      cache_read_tokens: t.cacheRead,
      cache_write_cost_usd: usd(t.cacheWriteCost),
      write_over_read_threshold: THRESHOLDS.CACHE_CHURN_WRITE_OVER_READ,
      estimate_method: `unjustified write-spend share × ${THRESHOLDS.CONSERVATISM} conservatism, scaled 28d→month`,
    },
    related_levers: ['R6', 'R2'],
    estimated_monthly_savings_usd: usd(estimate),
  }
}

function detectFrontierOverreliance(
  cells: InsightCell[],
  catalog: CatalogEntry[],
  lines: RateLineLite[],
  scale: number,
): Finding | null {
  const byModel = new Map<string, number>()
  for (const c of cells) byModel.set(c.model, (byModel.get(c.model) ?? 0) + c.cost_usd)
  let total = 0
  let classified = 0
  let frontier = 0
  let topFrontierModel = ''
  let topFrontierCost = 0
  for (const [model, cost] of byModel) {
    total += cost
    const tier = resolveTier(model, catalog)
    if (!tier) continue
    classified += cost
    if (tier === 'frontier') {
      frontier += cost
      if (cost > topFrontierCost) {
        topFrontierCost = cost
        topFrontierModel = model
      }
    }
  }
  if (total < THRESHOLDS.FRONTIER_MIN_SPEND_USD) return null
  if (classified <= 0) return null
  if (classified / total < THRESHOLDS.FRONTIER_MIN_CLASSIFIED_RATIO) return null
  const share = frontier / classified
  if (share <= THRESHOLDS.FRONTIER_MIN_SHARE) return null

  const { ratio, method } = cheaperModelPriceRatio(lines, topFrontierModel)
  const estimate =
    frontier * (1 - ratio) * THRESHOLDS.CONSERVATISM * scale
  return {
    id: 'frontier-overreliance',
    severity: severityFor(estimate),
    group: 'tool-mastery',
    headline: `${Math.round(
      share * 100,
    )}% of your classified spend runs on frontier-tier models. Many routine tasks work well on a workhorse-tier model at a fraction of the token cost: worth a try where the task allows.`,
    evidence: {
      frontier_spend_usd: usd(frontier),
      classified_spend_usd: usd(classified),
      total_spend_usd: usd(total),
      frontier_share: Number(share.toFixed(4)),
      threshold: THRESHOLDS.FRONTIER_MIN_SHARE,
      top_frontier_model: topFrontierModel,
      rate_ratio: Number(ratio.toFixed(4)),
      estimate_method: `frontier spend × (1 − ${method}) × ${THRESHOLDS.CONSERVATISM} conservatism, scaled 28d→month`,
    },
    related_levers: ['R1'],
    estimated_monthly_savings_usd: usd(estimate),
  }
}

function detectModelConcentration(cells: InsightCell[]): Finding | null {
  const byModel = new Map<string, number>()
  let total = 0
  for (const c of cells) {
    byModel.set(c.model, (byModel.get(c.model) ?? 0) + c.cost_usd)
    total += c.cost_usd
  }
  if (total < THRESHOLDS.CONCENTRATION_MIN_SPEND_USD) return null
  if (byModel.size > THRESHOLDS.CONCENTRATION_MAX_DISTINCT) return null
  const [topModel, topCost] = [...byModel.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0]
  const share = total > 0 ? topCost / total : 0
  if (share <= THRESHOLDS.CONCENTRATION_TOP_SHARE) return null
  return {
    id: 'model-concentration',
    severity: 'low',
    group: 'tool-mastery',
    headline: `${Math.round(share * 100)}% of your spend goes to a single model (${topModel}) across only ${byModel.size} distinct model${
      byModel.size === 1 ? '' : 's'
    }. Different tasks benefit from different models; the playbook's routing lever has examples.`,
    evidence: {
      top_model: topModel,
      top_share: Number(share.toFixed(4)),
      distinct_models: byModel.size,
      total_spend_usd: usd(total),
      max_share_threshold: THRESHOLDS.CONCENTRATION_TOP_SHARE,
    },
    related_levers: ['R1'],
    estimated_monthly_savings_usd: null,
  }
}

function detectAuxOverhead(cells: InsightCell[], scale: number): Finding | null {
  let main = 0
  let aux = 0
  let auxCost = 0
  for (const c of cells) {
    const lane = classifyQuerySource(c.query_source)
    if (lane === 'unknown') continue
    if (lane === 'main') main += c.tokens
    else {
      aux += c.tokens
      auxCost += c.cost_usd
    }
  }
  const known = main + aux
  if (known < THRESHOLDS.AUX_MIN_TOKENS) return null
  if (main < THRESHOLDS.AUX_MIN_MAIN_TOKENS) return null
  const share = aux / known
  if (share <= THRESHOLDS.AUX_MIN_TOKEN_SHARE) return null
  const excessShare = share - THRESHOLDS.AUX_MIN_TOKEN_SHARE
  const estimate = auxCost * (excessShare / share) * scale
  return {
    id: 'aux-overhead',
    severity: severityFor(estimate),
    group: 'tool-mastery',
    headline: `${Math.round(
      share * 100,
    )}% of your classified token volume is harness overhead (auxiliary lanes like title generation), not your conversations. Output filtering keeps the harness lanes lean.`,
    evidence: {
      aux_tokens: aux,
      main_tokens: main,
      aux_share: Number(share.toFixed(4)),
      aux_cost_usd: usd(auxCost),
      threshold: THRESHOLDS.AUX_MIN_TOKEN_SHARE,
      estimate_method: 'aux cost × excess share over threshold, scaled 28d→month',
    },
    related_levers: ['R4'],
    estimated_monthly_savings_usd: usd(estimate),
  }
}

interface SignalStat {
  count: number
  avg: number
  min: number
  max: number
}

function signalStat(cells: SignalCell[], name: string): SignalStat | null {
  let count = 0
  let sum = 0
  let min = Infinity
  let max = -Infinity
  for (const c of cells) {
    if (c.signal_name !== name) continue
    count += c.sample_count
    sum += c.sum_value
    min = Math.min(min, c.min_value)
    max = Math.max(max, c.max_value)
  }
  if (count <= 0 || !Number.isFinite(min) || !Number.isFinite(max)) return null
  return { count, avg: sum / count, min, max }
}

function detectToolSurfaceBloat(cells: SignalCell[]): Finding | null {
  const tools = signalStat(cells, 'tool_count')
  const mcp = signalStat(cells, 'mcp_count')
  const toolsOk = !!tools && tools.count >= THRESHOLDS.SIGNAL_MIN_SAMPLES
  const mcpOk = !!mcp && mcp.count >= THRESHOLDS.SIGNAL_MIN_SAMPLES
  const toolsFire = toolsOk && tools!.avg >= THRESHOLDS.TOOL_BLOAT_AVG_TOOLS
  const mcpFire = mcpOk && mcp!.avg >= THRESHOLDS.TOOL_BLOAT_AVG_MCP
  if (!toolsFire && !mcpFire) return null

  const parts: string[] = []
  if (toolsOk) parts.push(`${Math.round(tools!.avg)} tool definitions`)
  if (mcpOk) parts.push(`${Math.round(mcp!.avg)} MCP servers`)
  return {
    id: 'tool-surface-bloat',
    severity: 'low',
    group: 'tool-mastery',
    headline: `Your sessions carry a large tool surface: on average ${parts.join(
      ' and ',
    )} are advertised to the model. Every tool's schema is re-sent as input on each request; curating to the handful you actually use trims that overhead on every turn.`,
    evidence: {
      avg_tool_count: toolsOk ? Number(tools!.avg.toFixed(1)) : null,
      max_tool_count: toolsOk ? tools!.max : null,
      avg_mcp_count: mcpOk ? Number(mcp!.avg.toFixed(1)) : null,
      max_mcp_count: mcpOk ? mcp!.max : null,
      tool_threshold: THRESHOLDS.TOOL_BLOAT_AVG_TOOLS,
      mcp_threshold: THRESHOLDS.TOOL_BLOAT_AVG_MCP,
      samples: (toolsOk ? tools!.count : 0) + (mcpOk ? mcp!.count : 0),
    },
    related_levers: ['R7'],
    estimated_monthly_savings_usd: null,
  }
}

function detectContextSaturation(cells: SignalCell[]): Finding | null {
  const ctx = signalStat(cells, 'ctx_pct')
  if (!ctx || ctx.count < THRESHOLDS.SIGNAL_MIN_SAMPLES) return null
  if (ctx.max < THRESHOLDS.CTX_SATURATION_MAX_PCT || ctx.avg < THRESHOLDS.CTX_SATURATION_AVG_PCT) return null
  const maxPct = Math.min(100, Math.round(ctx.max))
  const avgPct = Math.min(100, Number(ctx.avg.toFixed(1)))
  return {
    id: 'context-saturation',
    severity: 'low',
    group: 'context-management',
    headline: `Your sessions regularly run near the context ceiling, peaking at ${maxPct}% of the window with a ${Math.round(
      avgPct,
    )}% average. Compacting or clearing before it fills avoids paying to re-read a bloated context (and the auto-compaction churn that follows).`,
    evidence: {
      max_ctx_pct: maxPct,
      avg_ctx_pct: avgPct,
      max_threshold: THRESHOLDS.CTX_SATURATION_MAX_PCT,
      avg_threshold: THRESHOLDS.CTX_SATURATION_AVG_PCT,
      samples: ctx.count,
    },
    related_levers: ['R2'],
    estimated_monthly_savings_usd: null,
  }
}

function detectTurnChurn(cells: SignalCell[]): Finding | null {
  const turns = signalStat(cells, 'turn_count')
  if (!turns || turns.count < THRESHOLDS.SIGNAL_MIN_SAMPLES) return null
  if (turns.avg < THRESHOLDS.TURN_CHURN_AVG) return null
  return {
    id: 'turn-churn',
    severity: 'low',
    group: 'session-hygiene',
    headline: `Your agent turns average ${Math.round(
      turns.avg,
    )} iterations (peaking at ${Math.round(
      turns.max,
    )}). Tighter, more specific prompts, or planning the change before executing, reach the same outcome in fewer paid round-trips.`,
    evidence: {
      avg_turn_count: Number(turns.avg.toFixed(1)),
      max_turn_count: turns.max,
      threshold: THRESHOLDS.TURN_CHURN_AVG,
      samples: turns.count,
    },
    related_levers: ['R8'],
    estimated_monthly_savings_usd: null,
  }
}

// why(provider): Claude Code's api_request carries no thinking or effort field and thinking bills as output, so a conversation whose spend is mostly the model's own output on short tasks is the readable sign of a high effort dial.
function detectThinkingOnRoutineWork(
  cells: InsightCell[],
  signalCells: SignalCell[],
  catalog: CatalogEntry[],
  cohort: OutputCohort | null,
  scale: number,
): Finding | null {
  let main = 0
  let output = 0
  for (const c of cells) {
    if (!isOwnConversation(c.query_source)) continue
    main += c.cost_usd
    if (c.token_type === 'output') output += c.cost_usd
  }
  if (main < THRESHOLDS.OUTPUT_HEAVY_MIN_SPEND_USD) return null
  const share = output / main
  if (share < THRESHOLDS.OUTPUT_HEAVY_MIN_SHARE) return null
  const turns = signalStat(signalCells, 'turn_count')
  const turnsKnown = !!turns && turns.count >= THRESHOLDS.SIGNAL_MIN_SAMPLES
  if (turnsKnown && turns!.avg > THRESHOLDS.OUTPUT_HEAVY_MAX_AVG_TURNS) return null
  // why(invariant): output also grows with legitimate code writing, so with a big enough cohort on the same model tier the person must sit at or above its 75th percentile, and the saving counts only the share above its median.
  const peers = cohort && cohort.people >= THRESHOLDS.OUTPUT_COHORT_MIN_PEOPLE ? cohort : null
  const own = peers ? mainShareOnTier(cells, catalog, peers.tier) : null
  if (peers && own && own.share < peers.p75) return null
  const baseline = Math.max(THRESHOLDS.OUTPUT_HEAVY_BASELINE_SHARE, peers?.median ?? 0)
  if (share <= baseline) return null
  const estimate = (share - baseline) * main * THRESHOLDS.CONSERVATISM * scale
  return {
    id: 'thinking-on-routine-work',
    severity: severityFor(estimate),
    group: 'tool-mastery',
    headline: `${Math.round(share * 100)}% of your conversation spend is the model's own output${
      turnsKnown ? `, on tasks that average ${Math.round(turns!.avg)} turns` : ''
    }. That is likely where extended thinking and high effort land. If you have either on by default, try it off for routine edits.`,
    evidence: {
      output_spend_usd: usd(output),
      main_spend_usd: usd(main),
      output_share: Number(share.toFixed(4)),
      threshold: THRESHOLDS.OUTPUT_HEAVY_MIN_SHARE,
      avg_turn_count: turnsKnown ? Number(turns!.avg.toFixed(1)) : null,
      compared_with_peers: peers ? 'yes' : 'no',
      estimate_method: `(output share − ${peers ? 'peer median' : THRESHOLDS.OUTPUT_HEAVY_BASELINE_SHARE}, at least ${THRESHOLDS.OUTPUT_HEAVY_BASELINE_SHARE}) × conversation spend × ${THRESHOLDS.CONSERVATISM} conservatism, scaled 28d→month`,
    },
    related_levers: ['R5'],
    estimated_monthly_savings_usd: usd(estimate),
  }
}

function detectSubagentsOnFrontier(
  cells: InsightCell[],
  catalog: CatalogEntry[],
  lines: RateLineLite[],
  scale: number,
): Finding | null {
  let classified = 0
  let frontier = 0
  const byModel = new Map<string, number>()
  for (const c of cells) {
    if (!(c.query_source ?? '').trim().toLowerCase().startsWith('agent:')) continue
    const tier = resolveTier(c.model, catalog)
    if (!tier) continue
    classified += c.cost_usd
    if (tier === 'frontier') {
      frontier += c.cost_usd
      byModel.set(c.model, (byModel.get(c.model) ?? 0) + c.cost_usd)
    }
  }
  if (classified < THRESHOLDS.SUBAGENT_MIN_SPEND_USD) return null
  const share = frontier / classified
  if (share < THRESHOLDS.SUBAGENT_FRONTIER_MIN_SHARE) return null
  const topModel = [...byModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
  const { ratio, method } = cheaperModelPriceRatio(lines, topModel)
  const estimate = frontier * (1 - ratio) * THRESHOLDS.CONSERVATISM * scale
  return {
    id: 'subagents-on-frontier',
    severity: severityFor(estimate),
    group: 'tool-mastery',
    headline: `${Math.round(share * 100)}% of your subagents' spend runs on frontier-tier models. Searching, reading and summarising rarely need one: give your subagents a lighter model.`,
    evidence: {
      subagent_frontier_spend_usd: usd(frontier),
      subagent_spend_usd: usd(classified),
      frontier_share: Number(share.toFixed(4)),
      threshold: THRESHOLDS.SUBAGENT_FRONTIER_MIN_SHARE,
      top_frontier_model: topModel,
      rate_ratio: Number(ratio.toFixed(4)),
      estimate_method: `subagent frontier spend × (1 − ${method}) × ${THRESHOLDS.CONSERVATISM} conservatism, scaled 28d→month`,
    },
    related_levers: ['R9'],
    estimated_monthly_savings_usd: usd(estimate),
  }
}

// why(invariant): R5 is about the person's own conversation; subagent work is R9's habit, so `agent:` lanes are left out of every R5 sum and of its cohort.
export function isOwnConversation(querySource: string | null | undefined): boolean {
  return classifyQuerySource(querySource) === 'main' && !(querySource ?? '').trim().toLowerCase().startsWith('agent:')
}

export interface OutputCohort {
  tier: CatalogEntry['tier']
  people: number
  median: number
  p75: number
}

function mainShareOnTier(cells: InsightCell[], catalog: CatalogEntry[], tier: CatalogEntry['tier']): { share: number; spend: number } | null {
  let spend = 0
  let output = 0
  for (const c of cells) {
    if (!isOwnConversation(c.query_source) || resolveTier(c.model, catalog) !== tier) continue
    spend += c.cost_usd
    if (c.token_type === 'output') output += c.cost_usd
  }
  return spend > 0 ? { share: output / spend, spend } : null
}

// why(invariant): the person's tier is where most of their own conversation spend runs, so they are compared with people paying for the same kind of model.
export function dominantMainTier(cells: InsightCell[], catalog: CatalogEntry[]): CatalogEntry['tier'] | null {
  const by = new Map<CatalogEntry['tier'], number>()
  for (const c of cells) {
    if (!isOwnConversation(c.query_source)) continue
    const tier = resolveTier(c.model, catalog)
    if (tier) by.set(tier, (by.get(tier) ?? 0) + c.cost_usd)
  }
  return [...by.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

export function outputHeavyCandidate(cells: InsightCell[]): boolean {
  let main = 0
  let output = 0
  for (const c of cells) {
    if (!isOwnConversation(c.query_source)) continue
    main += c.cost_usd
    if (c.token_type === 'output') output += c.cost_usd
  }
  return main >= THRESHOLDS.OUTPUT_HEAVY_MIN_SPEND_USD && output / main >= THRESHOLDS.OUTPUT_HEAVY_MIN_SHARE
}

export function detectFindings(
  cells: InsightCell[],
  catalog: CatalogEntry[],
  lines: RateLineLite[],
  signalCells: SignalCell[] = [],
  // why(invariant): the detectors read a 28-day window by default and scale it to a month; a caller reading a whole closed month passes 1, so its estimate is that month's own.
  monthlyScale: number = THRESHOLDS.MONTHLY_SCALE,
  outputCohort: OutputCohort | null = null,
): Finding[] {
  const findings = [
    detectCacheHitStarvation(cells, lines, monthlyScale),
    detectCacheWriteChurn(cells, monthlyScale),
    detectFrontierOverreliance(cells, catalog, lines, monthlyScale),
    detectModelConcentration(cells),
    detectAuxOverhead(cells, monthlyScale),
    detectToolSurfaceBloat(signalCells),
    detectContextSaturation(signalCells),
    detectTurnChurn(signalCells),
    detectThinkingOnRoutineWork(cells, signalCells, catalog, outputCohort, monthlyScale),
    detectSubagentsOnFrontier(cells, catalog, lines, monthlyScale),
  ].filter((f): f is Finding => f !== null)
  return findings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'medium' ? -1 : 1
    return (
      Number(b.estimated_monthly_savings_usd ?? 0) - Number(a.estimated_monthly_savings_usd ?? 0)
    )
  })
}

interface SignalCellRow extends Record<string, unknown> {
  tool: string
  signal_name: string
  sample_count: string
  sum_value: string
  min_value: string
  max_value: string
}

// why(rls): teammate_id is filtered explicitly so the read stays scoped on the owner connection, where RLS is bypassed
export async function fetchSignalCells(
  tx: Tx,
  teammateId: string,
  window: { startIso: string; endIso: string },
): Promise<SignalCell[]> {
  const rows = await tx.execute<SignalCellRow>(sql`
    SELECT tool, signal_name,
           COUNT(*)::text          AS sample_count,
           SUM(value)::text        AS sum_value,
           MIN(value)::text        AS min_value,
           MAX(value)::text        AS max_value
    FROM usage_signal_record
    WHERE teammate_id = ${teammateId}::uuid
      AND ts_event >= ${window.startIso}::timestamptz
      AND ts_event <  ${window.endIso}::timestamptz
    GROUP BY tool, signal_name
  `)
  return [...rows].map((r) => ({
    tool: r.tool,
    signal_name: r.signal_name,
    sample_count: Number(r.sample_count),
    sum_value: Number(r.sum_value),
    min_value: Number(r.min_value),
    max_value: Number(r.max_value),
  }))
}

// why(perf): one catalog read per transaction; only a transaction is memoised, a long-lived handle reads afresh
const catalogByTx = new WeakMap<object, Promise<CatalogEntry[]>>()

export function fetchCatalog(tx: Tx): Promise<CatalogEntry[]> {
  if (!(tx instanceof PgTransaction)) return readCatalog(tx)
  let read = catalogByTx.get(tx)
  if (!read) {
    read = readCatalog(tx)
    catalogByTx.set(tx, read)
  }
  return read
}

async function readCatalog(tx: Tx): Promise<CatalogEntry[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    SELECT model_pattern, tier, sort_order FROM model_catalog WHERE is_active = true
  `)
  return [...rows].map((r) => ({
    model_pattern: String(r.model_pattern),
    tier: String(r.tier) as CatalogEntry['tier'],
    sort_order: Number(r.sort_order),
  }))
}

export async function fetchRateLines(tx: Tx): Promise<RateLineLite[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    SELECT rl.unit, rl.model, rl.unit_qty::text AS unit_qty, rl.unit_cost_usd::text AS unit_cost_usd
    FROM rate_line rl
    JOIN rate_card rc ON rc.id = rl.rate_card_id
    WHERE rc.scope_key = 'anthropic:claude-code'
      AND rc.retired_at IS NULL
      AND rc.effective @> now()
  `)
  return [...rows].map((r) => ({
    unit: String(r.unit),
    model: r.model === null ? null : String(r.model),
    unit_qty: Number(r.unit_qty),
    unit_cost_usd: Number(r.unit_cost_usd),
  }))
}

// why(invariant): a session spanning a card change, or one no card covers, gets no lines, so it is shown as priced for the whole session.
export async function fetchRateLinesDuring(
  tx: Tx,
  startTs: string,
  endTs: string,
  regionId: string | null,
): Promise<RateLineLite[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    WITH cand AS (
      SELECT rc.id, rc.effective, rc.region_id, rc.version FROM rate_card rc
       WHERE rc.scope_key = 'anthropic:claude-code'
         AND rc.retired_at IS NULL
         AND rc.cou_id IS NULL
         AND (rc.region_id IS NULL OR rc.region_id = ${regionId}::uuid)
    ), at_start AS (
      SELECT id, effective, region_id, version FROM cand
       WHERE effective @> ${startTs}::timestamptz
       ORDER BY (region_id IS NOT NULL) DESC, version DESC LIMIT 1
    )
    SELECT rl.unit, rl.model, rl.unit_qty::text AS unit_qty, rl.unit_cost_usd::text AS unit_cost_usd
      FROM rate_line rl
      JOIN at_start s ON s.id = rl.rate_card_id
     WHERE s.effective @> ${endTs}::timestamptz
       AND NOT EXISTS (
         SELECT 1 FROM cand c
          WHERE c.id <> s.id
            AND c.effective && tstzrange(${startTs}::timestamptz, ${endTs}::timestamptz, '[]')
            -- why(invariant): only a card that outranks the chosen one (own region over global, then a higher version) would price part of the session; a global card under a region card never does.
            AND ((c.region_id IS NOT NULL AND s.region_id IS NULL)
                 OR ((c.region_id IS NOT NULL) = (s.region_id IS NOT NULL) AND c.version > s.version))
       )
  `)
  return [...rows].map((r) => ({
    unit: String(r.unit),
    model: r.model === null ? null : String(r.model),
    unit_qty: Number(r.unit_qty),
    unit_cost_usd: Number(r.unit_cost_usd),
  }))
}

interface CohortRow extends Record<string, unknown> {
  people: string
  median: string | null
  p75: string | null
}

// why(perf): the cohort is everyone's aggregate for one tier and window, so it is read once per tier and UTC day per process, and only for a person who already passes the absolute gates.
const cohortCache = new Map<string, Promise<OutputCohort>>()
const COHORT_CACHE_MAX = 32

// why(security): the cohort is computed in aggregate and only its percentiles leave the database; no other person's figure is returned or shown.
export function fetchOutputCohort(
  tx: Tx,
  tier: CatalogEntry['tier'],
  catalog: CatalogEntry[],
  window: { startIso: string; endIso: string },
): Promise<OutputCohort> {
  const key = `${tier}|${window.startIso.slice(0, 10)}|${window.endIso.slice(0, 10)}`
  const hit = cohortCache.get(key)
  if (hit) return hit
  const patterns = catalog.filter((c) => c.tier === tier).map((c) => `%${c.model_pattern.toLowerCase()}%`)
  const exact = [...MAIN_EXACT]
  const prefixes = MAIN_PREFIXES.filter((p) => p !== 'agent:').map((p) => `${p}%`)
  const read = (async (): Promise<OutputCohort> => {
    if (!patterns.length) return { tier, people: 0, median: 0, p75: 0 }
    const rows = await tx.execute<CohortRow>(sql`
      WITH per AS (
        SELECT scope_id,
               SUM(total_cost_usd) AS spend,
               SUM(total_cost_usd) FILTER (WHERE token_type = 'output') AS output
        FROM attribution_aggregate
        WHERE scope_type = 'teammate' AND period_kind = 'day'
          AND period_start >= ${window.startIso}::timestamptz
          AND period_start <  ${window.endIso}::timestamptz
          AND lower(model) LIKE ANY (${sql.param(patterns)}::text[])
          AND (lower(trim(query_source)) = ANY (${sql.param(exact)}::text[])
               OR lower(trim(query_source)) LIKE ANY (${sql.param(prefixes)}::text[]))
        GROUP BY scope_id
        HAVING SUM(total_cost_usd) >= ${THRESHOLDS.OUTPUT_HEAVY_MIN_SPEND_USD}
      )
      SELECT COUNT(*)::text AS people,
             percentile_cont(0.5)  WITHIN GROUP (ORDER BY COALESCE(output, 0) / spend)::text AS median,
             percentile_cont(0.75) WITHIN GROUP (ORDER BY COALESCE(output, 0) / spend)::text AS p75
      FROM per
    `)
    const r = [...rows][0]
    return { tier, people: Number(r?.people ?? 0), median: Number(r?.median ?? 0), p75: Number(r?.p75 ?? 0) }
  })()
  if (cohortCache.size >= COHORT_CACHE_MAX) cohortCache.delete(cohortCache.keys().next().value as string)
  cohortCache.set(key, read)
  read.catch(() => cohortCache.delete(key))
  return read
}

export async function outputCohortFor(
  tx: Tx,
  cells: InsightCell[],
  catalog: CatalogEntry[],
  window: { startIso: string; endIso: string },
): Promise<OutputCohort | null> {
  if (!outputHeavyCandidate(cells)) return null
  const tier = dominantMainTier(cells, catalog)
  return tier ? fetchOutputCohort(tx, tier, catalog, window) : null
}
