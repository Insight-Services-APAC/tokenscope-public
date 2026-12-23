import { sql, type SQL } from 'drizzle-orm'
import { rateCardScopeKey } from '../admin/rate-card-scope'
import { PgTransaction } from 'drizzle-orm/pg-core'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { FrontierPricing } from '../../shared/finops/opportunities'
import { classifyQuerySource, MAIN_EXACT, MAIN_PREFIXES } from '../../shared/usage/query-source'
import { modelDisplay } from '../../shared/format/model-display'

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
  scope?: string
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

const OPENAI_MODEL = /^(gpt|o\d|codex)/i

const CLAUDE_CARD = rateCardScopeKey('claude-code')!
const CODEX_CARD = rateCardScopeKey('codex')!

// why(provider): a line prices only usage of its own card (no scope means the Claude Code card), exact model first, then the card's model-less line, as computeCost applies cards; a caller knowing only the model reads the card from its name.
function ratePerToken(
  lines: RateLineLite[],
  unit: string,
  model: string,
  card: string = OPENAI_MODEL.test(model.trim()) ? CODEX_CARD : CLAUDE_CARD,
): number | null {
  const candidates = lines.filter((l) => l.unit === unit && l.unit_qty > 0 && (l.scope ?? CLAUDE_CARD) === card)
  const exact = candidates.find((l) => l.model === model)
  const line = exact ?? candidates.find((l) => l.model === null)
  if (!line) return null
  return line.unit_cost_usd / line.unit_qty
}

// why(provider): a turn is priced only when every rate it reads is a real positive price; a zero or negative line is a card not yet filled in, and blending it into a positive turn would claim a gap the card never stated.
function turnCost(lines: RateLineLite[], model: string, card?: string): number | null {
  const input = ratePerToken(lines, 'input', model, card)
  const output = ratePerToken(lines, 'output', model, card)
  const cached = ratePerToken(lines, 'cache-read', model, card) ?? input
  if (input == null || output == null || cached == null) return null
  if (!(input > 0 && output > 0 && cached > 0)) return null
  return 5000 * 0.6 * input + 5000 * 0.4 * cached + 1000 * output
}

export function blendedCostPerTurn(lines: RateLineLite[], model: string): number | null {
  return turnCost(lines, model)
}

// why(invariant): one definition of "what a workhorse-tier turn costs against a frontier turn", used by the personal finding and the unit forecast so the two quote the same ratio.
export const CHEAPER_MODEL_REFERENCE = { anthropic: 'claude-sonnet', openai: 'gpt-5-mini' } as const

export function cheaperModelReference(frontierModel: string): string {
  return OPENAI_MODEL.test(frontierModel.trim()) ? CHEAPER_MODEL_REFERENCE.openai : CHEAPER_MODEL_REFERENCE.anthropic
}

const hasOwnLine = (lines: RateLineLite[], unit: string, model: string, card: string) =>
  lines.some((l) => l.unit === unit && l.unit_qty > 0 && (l.scope ?? CLAUDE_CARD) === card && l.model === model)

// why(provider): the Claude version in a model id (claude-sonnet-5-5 is 5.5, claude-3-5-sonnet-20241022 is 3.5), read as the model's display name reads it; null for an id with none, and for a non-Claude id, whose names carry no comparable version.
function claudeVersion(model: string): number[] | null {
  const shown = modelDisplay(model)
  if (shown.family === 'gpt' || shown.family === 'other') return null
  const v = /(\d+(?:\.\d+)*)$/.exec(shown.label)
  return v ? v[1]!.split('.').map(Number) : null
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

// why(provider): the cheaper model is a real line of the same card of the reference model, never the card's model-less line: for Claude a line whose id reads as a Sonnet (so the older claude-3-7-sonnet-20250219 form counts too), for OpenAI one whose id carries the reference. Of several, the newest by the version in its id, as a move made today lands on the current model and the card keeps older lines to price past usage; when no id carries a version, the dearest, so the gap is never overstated. A turn priced at zero or less prices nothing.
function workhorseTurn(lines: RateLineLite[], card: string, frontierModel: string): { model: string; turn: number } | null {
  const reference = cheaperModelReference(frontierModel)
  const isReference =
    reference === CHEAPER_MODEL_REFERENCE.anthropic
      ? (model: string) => modelDisplay(model).family === 'sonnet'
      : (model: string) => model.toLowerCase().includes(reference)
  let newest: { model: string; turn: number; version: number[] } | null = null
  let dearest: { model: string; turn: number } | null = null
  for (const l of lines) {
    if (l.unit !== 'output' || l.model === null || (l.scope ?? CLAUDE_CARD) !== card) continue
    if (!isReference(l.model)) continue
    const turn = turnCost(lines, l.model, card)
    if (turn === null || turn <= 0) continue
    if (!dearest || turn > dearest.turn) dearest = { model: l.model, turn }
    const version = claudeVersion(l.model)
    if (!version) continue
    const order = newest ? compareVersions(version, newest.version) : 1
    if (order > 0 || (order === 0 && turn > newest!.turn)) newest = { model: l.model, turn, version }
  }
  return newest ? { model: newest.model, turn: newest.turn } : dearest
}

export type FrontierSpendCell = Pick<InsightCell, 'tool' | 'model' | 'cost_usd'>

export interface FrontierMovePrice {
  saving: number
  pricedUsd: number
  unpricedUsd: number
  pricedKeys: string[]
  unpricedModels: string[]
  noWorkhorseModels: string[]
  workhorseModels: string[]
  gaps: Record<string, number>
}

export function frontierPriceKey(tool: string, model: string): string {
  return `${rateCardScopeKey(tool) ?? ''}/${model}`
}

const addOnce = (list: string[], value: string) => {
  if (!list.includes(value)) list.push(value)
}

// why(provider): each frontier model is priced only from its own output line on its own card against that card's workhorse line, as the cache detector prices each model at its own card; a model with no line of its own, or no workhorse to move to, saves nothing rather than a guessed ratio.
export function priceFrontierMove(cells: FrontierSpendCell[], lines: RateLineLite[]): FrontierMovePrice {
  const byModel = new Map<string, { card: string | null; model: string; usd: number }>()
  for (const c of cells) {
    const key = frontierPriceKey(c.tool, c.model)
    const m = byModel.get(key) ?? { card: rateCardScopeKey(c.tool), model: c.model, usd: 0 }
    m.usd += c.cost_usd
    byModel.set(key, m)
  }
  const out: FrontierMovePrice = {
    saving: 0, pricedUsd: 0, unpricedUsd: 0, pricedKeys: [], unpricedModels: [], noWorkhorseModels: [], workhorseModels: [], gaps: {},
  }
  for (const [key, m] of [...byModel.entries()].sort((a, b) => b[1].usd - a[1].usd)) {
    const own = m.card && hasOwnLine(lines, 'output', m.model, m.card) ? turnCost(lines, m.model, m.card) : null
    const frontier = own !== null && own > 0 ? own : null
    const workhorse = m.card && frontier !== null ? workhorseTurn(lines, m.card, m.model) : null
    if (frontier === null || !workhorse) {
      out.unpricedUsd += m.usd
      addOnce(out.unpricedModels, m.model)
      if (frontier !== null) addOnce(out.noWorkhorseModels, m.model)
      continue
    }
    const gap = Math.min(1, Math.max(0, 1 - workhorse.turn / frontier))
    out.pricedUsd += m.usd
    out.saving += m.usd * gap
    out.pricedKeys.push(key)
    out.gaps[key] = gap
    addOnce(out.workhorseModels, workhorse.model)
  }
  return out
}

// why(invariant): the one per-model saving: each frontier dollar saves its own (card, model) gap, and a model with no gap saves nothing, so a total over cells never spreads one model's gap onto another's work.
export function frontierSaving(cells: FrontierSpendCell[], gaps: Readonly<Record<string, number>>): number {
  let saving = 0
  for (const c of cells) {
    const key = frontierPriceKey(c.tool, c.model)
    if (Object.hasOwn(gaps, key)) saving += c.cost_usd * gaps[key]!
  }
  return saving
}

const listOrNull = (list: string[]) => (list.length ? list.join(', ') : null)
const listOf = (value: number | string | null | undefined) => (typeof value === 'string' && value ? value.split(', ') : [])

function frontierMoveEvidence(p: FrontierMovePrice): Record<string, number | string | null> {
  return {
    rate_ratio: p.pricedUsd > 0 ? Number((1 - p.saving / p.pricedUsd).toFixed(4)) : null,
    priced_frontier_spend_usd: usd(p.pricedUsd),
    unpriced_frontier_spend_usd: usd(p.unpricedUsd),
    priced_models: listOrNull(p.pricedKeys),
    priced_model_gaps: listOrNull(p.pricedKeys.map((k) => `${k}=${p.gaps[k]!}`)),
    unpriced_models: listOrNull(p.unpricedModels),
    no_workhorse_models: listOrNull(p.noWorkhorseModels),
    workhorse_reference: listOrNull(p.workhorseModels),
  }
}

export function frontierGapsOf(finding: Finding | undefined): Record<string, number> {
  const gaps: Record<string, number> = {}
  for (const entry of listOf(finding?.evidence.priced_model_gaps)) {
    const at = entry.lastIndexOf('=')
    const gap = Number(entry.slice(at + 1))
    if (at > 0 && Number.isFinite(gap)) gaps[entry.slice(0, at)] = Math.min(1, Math.max(0, gap))
  }
  return gaps
}

export function frontierPricingOf(finding: Finding): FrontierPricing | null {
  if (finding.id !== 'frontier-overreliance' && finding.id !== 'subagents-on-frontier') return null
  const noWorkhorse = listOf(finding.evidence.no_workhorse_models)
  return {
    pricedUsd: Number(finding.evidence.priced_frontier_spend_usd ?? 0),
    unpricedUsd: Number(finding.evidence.unpriced_frontier_spend_usd ?? 0),
    noLineModels: listOf(finding.evidence.unpriced_models).filter((m) => !noWorkhorse.includes(m)),
    noWorkhorseModels: noWorkhorse,
  }
}

const namedModels = (models: string[]) =>
  models.length > 3 ? `${models.slice(0, 3).join(', ')} and ${models.length - 3} more` : models.join(', ')

export function notPricedText(noLineModels: string[], noWorkhorseModels: string[]): string {
  const reasons = [
    ...(noLineModels.length ? [`no rate line for ${namedModels(noLineModels)}`] : []),
    ...(noWorkhorseModels.length ? [`no cheaper model on the rate card for ${namedModels(noWorkhorseModels)}`] : []),
  ]
  return `Not priced: ${reasons.length ? reasons.join('; ') : 'no frontier model has a rate line of its own'}`
}

function frontierMoveMethod(p: FrontierMovePrice, what: string): string {
  if (p.pricedUsd <= 0) return 'not priced: no frontier model has a rate line of its own and a workhorse line on its card'
  return `each ${what} frontier model's spend × (1 − workhorse $/turn ÷ its own $/turn, from its own rate line) × ${THRESHOLDS.CONSERVATISM} conservatism, scaled 28d→month; a model with no rate line of its own adds nothing`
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

export function laneTotals(cells: InsightCell[]): LaneTotals {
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

  // why(provider): each tool and model's own shortfall to the target is priced at the rates of that tool's own card, so a Codex token is never priced at Claude's rate, a model already at the target saves nothing, and usage no card prices adds nothing.
  const byModel = new Map<
    string,
    { card: string; model: string; input: number; cacheRead: number }
  >()
  for (const c of cells) {
    if (c.token_type !== 'input' && c.token_type !== 'cache-read') continue
    const card = rateCardScopeKey(c.tool)
    if (!card) continue
    const key = `${card}|${c.model}`
    const m = byModel.get(key) ?? { card, model: c.model, input: 0, cacheRead: 0 }
    if (c.token_type === 'input') m.input += c.tokens
    else m.cacheRead += c.tokens
    byModel.set(key, m)
  }
  let movedValue = 0
  let priced = false
  for (const m of byModel.values()) {
    const inputRate = ratePerToken(lines, 'input', m.model, m.card)
    const cacheRate = ratePerToken(lines, 'cache-read', m.model, m.card)
    if (inputRate == null || cacheRate == null || inputRate <= cacheRate) continue
    priced = true
    const tokens = m.input + m.cacheRead
    const moved = Math.min(m.input, Math.max(0, THRESHOLDS.CACHE_HIT_TARGET_RATIO * tokens - m.cacheRead))
    movedValue += moved * (inputRate - cacheRate)
  }
  let estimate: number | null = null
  let method = 'no-rates'
  if (priced) {
    estimate = movedValue * THRESHOLDS.CONSERVATISM * scale
    method = `each model's moved-tokens to the target × its (input − cache-read rate) × ${THRESHOLDS.CONSERVATISM} conservatism, scaled 28d→month`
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

  const move = priceFrontierMove(
    cells.filter((c) => resolveTier(c.model, catalog) === 'frontier'),
    lines,
  )
  const estimate = move.pricedUsd > 0 ? move.saving * THRESHOLDS.CONSERVATISM * scale : null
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
      ...frontierMoveEvidence(move),
      estimate_method: frontierMoveMethod(move, 'classified'),
    },
    related_levers: ['R1'],
    estimated_monthly_savings_usd: estimate === null ? null : usd(estimate),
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

export function signalStat(cells: SignalCell[], name: string): SignalStat | null {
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

// why(provider): TokenScope does not read the effort level a request ran at, and thinking bills as output, so a conversation whose spend is mostly the model's own output on short tasks is the readable sign of a high effort dial.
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
  const frontierCells: InsightCell[] = []
  for (const c of cells) {
    if (!isSubagentWork(c.query_source)) continue
    const tier = resolveTier(c.model, catalog)
    if (!tier) continue
    classified += c.cost_usd
    if (tier === 'frontier') {
      frontier += c.cost_usd
      byModel.set(c.model, (byModel.get(c.model) ?? 0) + c.cost_usd)
      frontierCells.push(c)
    }
  }
  if (classified < THRESHOLDS.SUBAGENT_MIN_SPEND_USD) return null
  const share = frontier / classified
  if (share < THRESHOLDS.SUBAGENT_FRONTIER_MIN_SHARE) return null
  const topModel = [...byModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
  const move = priceFrontierMove(frontierCells, lines)
  const estimate = move.pricedUsd > 0 ? move.saving * THRESHOLDS.CONSERVATISM * scale : null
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
      ...frontierMoveEvidence(move),
      estimate_method: frontierMoveMethod(move, 'subagent'),
    },
    related_levers: ['R9'],
    estimated_monthly_savings_usd: estimate === null ? null : usd(estimate),
  }
}

// why(invariant): R5 is about the person's own conversation; subagent work is R9's habit, so `agent:` lanes are left out of every R5 sum and of its cohort.
export function isOwnConversation(querySource: string | null | undefined): boolean {
  return classifyQuerySource(querySource) === 'main' && !isSubagentWork(querySource)
}

export function isSubagentWork(querySource: string | null | undefined): boolean {
  return (querySource ?? '').trim().toLowerCase().startsWith('agent:')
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

// why(invariant): every detector except aux-overhead quotes half its arithmetic saving, so the full arithmetic is that estimate with the halving undone.
const UNHALVED_FINDINGS: ReadonlySet<string> = new Set(['aux-overhead'])

export function arithmeticSavings(finding: Finding): number | null {
  if (finding.estimated_monthly_savings_usd === null) return null
  const estimate = Number(finding.estimated_monthly_savings_usd)
  return UNHALVED_FINDINGS.has(finding.id) ? estimate : estimate / THRESHOLDS.CONSERVATISM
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

export type RateLineScope = { teammateId: string } | { costOwningUnitId: string } | { regionId: string | null }

// why(invariant): lines apply as the costing worker applies them (azure-monitor-reader.ts, priceFromChain): a card's line counts unless a narrower card of the same scope prices the same token type for that model or any model. Each line keeps its card's scope, so a Codex card's model-less line prices Codex usage only.
const chainLines = sql`
    SELECT ch.who_key, rl.unit, rl.model, rl.unit_qty::text AS unit_qty, rl.unit_cost_usd::text AS unit_cost_usd, ch.scope_key AS scope
      FROM chain ch
      JOIN rate_line rl ON rl.rate_card_id = ch.id
     WHERE NOT EXISTS (
       SELECT 1 FROM chain hi JOIN rate_line h ON h.rate_card_id = hi.id
        WHERE hi.who_key = ch.who_key AND hi.scope_key = ch.scope_key AND hi.tier > ch.tier
          AND h.unit = rl.unit AND (h.model IS NULL OR h.model = rl.model))`

function rateLineWho(scope: RateLineScope): SQL {
  if ('teammateId' in scope)
    return sql`SELECT ''::text AS who_key, (SELECT t.region_id FROM teammate t WHERE t.id = ${scope.teammateId}::uuid) AS region_id,
                      (SELECT c.cost_owning_unit_id FROM teammate t JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
                        WHERE t.id = ${scope.teammateId}::uuid) AS cou_id`
  if ('costOwningUnitId' in scope)
    return sql`SELECT ''::text AS who_key, (SELECT u.region_id FROM org_unit u WHERE u.id = ${scope.costOwningUnitId}::uuid) AS region_id,
                      ${scope.costOwningUnitId}::uuid AS cou_id`
  return sql`SELECT ''::text AS who_key, ${scope.regionId}::uuid AS region_id, NULL::uuid AS cou_id`
}

interface ChainLineRow extends Record<string, unknown> {
  who_key: string
  unit: string
  model: string | null
  unit_qty: string
  unit_cost_usd: string
  scope: string
}

// why(invariant): `at` is the instant whose cards apply, taken from the caller's server clock; without it the cards in force now apply, as the per-person readers have always read them.
async function fetchChainLines(tx: Tx, who: SQL, at?: string): Promise<ChainLineRow[]> {
  const instant = at === undefined ? sql`now()` : sql`${at}::timestamptz`
  // why(invariant): the cards chosen as the costing worker chooses them (Business Unit, then region, then organisation, the newest version of each), so an estimate never mixes in the prices of cards that do not price this usage.
  // why(invariant): a card counts while it was live at the instant, as the costing worker saw it when it priced that instant's usage; a card retired since still prices a past instant, so retiring one today never rewrites an earlier campaign checkpoint, and with no instant (now) a retired card is out.
  const rows = await tx.execute<ChainLineRow>(sql`
    WITH who AS (${who}), chain AS (
      SELECT DISTINCT ON (who_key, scope_key, tier) id, tier, scope_key, who_key
        FROM (SELECT rc.id, rc.version, rc.scope_key, who.who_key,
                     (CASE WHEN rc.cou_id IS NOT NULL THEN 2 WHEN rc.region_id IS NOT NULL THEN 1 ELSE 0 END) AS tier
                FROM rate_card rc, who
               WHERE rc.scope_key IN ('anthropic:claude-code', 'openai:codex')
                 AND (rc.retired_at IS NULL OR rc.retired_at > ${instant})
                 AND rc.effective @> ${instant}
                 AND ((rc.cou_id IS NULL AND (rc.region_id IS NULL OR rc.region_id = who.region_id))
                      OR rc.cou_id = who.cou_id)) c
       ORDER BY who_key, scope_key, tier DESC, version DESC
    )
    ${chainLines}
  `)
  return [...rows]
}

const lineOf = (r: ChainLineRow): RateLineLite => ({
  unit: String(r.unit),
  model: r.model === null ? null : String(r.model),
  unit_qty: Number(r.unit_qty),
  unit_cost_usd: Number(r.unit_cost_usd),
  scope: String(r.scope),
})

export async function fetchRateLines(tx: Tx, scope: RateLineScope, at?: string): Promise<RateLineLite[]> {
  return (await fetchChainLines(tx, rateLineWho(scope), at)).map(lineOf)
}

// why(invariant): `who` gives one row per pricing scope (who_key, region_id, cou_id), and each scope gets exactly the lines fetchRateLines gives a person placed there, in one read.
export async function fetchRateLinesByScope(tx: Tx, who: SQL, at: string): Promise<Map<string, RateLineLite[]>> {
  const out = new Map<string, RateLineLite[]>()
  for (const r of await fetchChainLines(tx, who, at)) {
    const list = out.get(r.who_key)
    if (list) list.push(lineOf(r))
    else out.set(r.who_key, [lineOf(r)])
  }
  return out
}

// why(invariant): a session spanning a card change, or one no card covers, gets no lines, so it is shown as priced for the whole session.
export async function fetchRateLinesDuring(
  tx: Tx,
  startTs: string,
  endTs: string,
  regionId: string | null,
  orgUnitId: string | null,
): Promise<RateLineLite[]> {
  // why(invariant): the joiner's precedence (Business Unit, then region, then organisation, then version), so the lines shown are the ones that priced the session.
  const rows = await tx.execute<Record<string, unknown>>(sql`
    WITH cand AS (
      SELECT rc.id, rc.effective, rc.version,
             (CASE WHEN rc.cou_id IS NOT NULL THEN 2 WHEN rc.region_id IS NOT NULL THEN 1 ELSE 0 END) AS tier
        FROM rate_card rc
       WHERE rc.scope_key = 'anthropic:claude-code'
         AND rc.retired_at IS NULL
         AND ((rc.cou_id IS NULL AND (rc.region_id IS NULL OR rc.region_id = ${regionId}::uuid))
              OR rc.cou_id = (SELECT c.cost_owning_unit_id FROM v_org_unit_cost_owner c
                               WHERE c.org_unit_id = ${orgUnitId}::uuid))
    ), pts AS (
      -- why(invariant): the lines can change only where a card starts or ends, so checking the session's start, its end and every boundary between covers every moment of it.
      SELECT ${startTs}::timestamptz AS at
      UNION SELECT ${endTs}::timestamptz
      UNION SELECT lower(c.effective) FROM cand c
             WHERE lower(c.effective) > ${startTs}::timestamptz AND lower(c.effective) <= ${endTs}::timestamptz
      UNION SELECT upper(c.effective) FROM cand c
             WHERE upper(c.effective) > ${startTs}::timestamptz AND upper(c.effective) <= ${endTs}::timestamptz
    ), in_force AS (
      SELECT DISTINCT ON (p.at, c.tier) p.at, c.id, c.tier
        FROM pts p JOIN cand c ON c.effective @> p.at
       ORDER BY p.at, c.tier, c.version DESC
    ), lines AS (
      SELECT f.at, rl.unit, rl.model, rl.unit_qty, rl.unit_cost_usd
        FROM in_force f
        JOIN rate_line rl ON rl.rate_card_id = f.id
       WHERE NOT EXISTS (
         SELECT 1 FROM in_force hi JOIN rate_line h ON h.rate_card_id = hi.id
          WHERE hi.at = f.at AND hi.tier > f.tier AND h.unit = rl.unit AND (h.model IS NULL OR h.model = rl.model))
    ), sig AS (
      SELECT p.at,
             COALESCE(jsonb_agg(jsonb_build_array(l.unit, l.model, l.unit_qty, l.unit_cost_usd)
                                ORDER BY l.unit, l.model NULLS FIRST, l.unit_qty, l.unit_cost_usd) FILTER (WHERE l.unit IS NOT NULL), '[]'::jsonb) AS s
        FROM pts p LEFT JOIN lines l ON l.at = p.at
       GROUP BY p.at
    )
    -- why(invariant): a card that changes no line the session is priced by (one shadowed by a higher tier) leaves the lines as they were, so it does not cost the session its prices.
    SELECT l.unit, l.model, l.unit_qty::text AS unit_qty, l.unit_cost_usd::text AS unit_cost_usd
      FROM lines l
     WHERE l.at = ${startTs}::timestamptz
       AND (SELECT count(DISTINCT s) FROM sig) = 1
       AND NOT EXISTS (SELECT 1 FROM sig WHERE s = '[]'::jsonb)
  `)
  return [...rows].map((r) => ({
    unit: String(r.unit),
    model: r.model === null ? null : String(r.model),
    unit_qty: Number(r.unit_qty),
    unit_cost_usd: Number(r.unit_cost_usd),
    scope: CLAUDE_CARD,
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
  const allPatterns = catalog.map((c) => `%${c.model_pattern.toLowerCase()}%`)
  const allTiers = catalog.map((c) => c.tier)
  const allOrders = catalog.map((c) => String(c.sort_order))
  const exact = [...MAIN_EXACT]
  const prefixes = MAIN_PREFIXES.filter((p) => p !== 'agent:').map((p) => `${p}%`)
  const read = (async (): Promise<OutputCohort> => {
    if (!patterns.length) return { tier, people: 0, median: 0, p75: 0 }
    // why(invariant): a model belongs to the tier of its winning catalogue entry (lowest sort_order, then catalogue order), the rule resolveTier applies, so a Flash or mini build matched by a broader frontier pattern stays out of the frontier cohort.
    const rows = await tx.execute<CohortRow>(sql`
      WITH cat AS (
        SELECT c.pat, c.tier, c.ord::int AS ord, c.idx
          FROM unnest(${sql.param(allPatterns)}::text[], ${sql.param(allTiers)}::text[], ${sql.param(allOrders)}::text[])
               WITH ORDINALITY AS c(pat, tier, ord, idx)
      ), per_model AS (
        SELECT scope_id, lower(model) AS m,
               SUM(total_cost_usd) AS spend,
               SUM(total_cost_usd) FILTER (WHERE token_type = 'output') AS output
        FROM attribution_aggregate
        WHERE scope_type = 'teammate' AND period_kind = 'day'
          AND period_start >= ${window.startIso}::timestamptz
          AND period_start <  ${window.endIso}::timestamptz
          AND lower(model) LIKE ANY (${sql.param(patterns)}::text[])
          AND (lower(trim(query_source)) = ANY (${sql.param(exact)}::text[])
               OR lower(trim(query_source)) LIKE ANY (${sql.param(prefixes)}::text[]))
        GROUP BY scope_id, lower(model)
      ), per AS (
        SELECT scope_id, SUM(spend) AS spend, SUM(output) AS output
        FROM per_model p
        WHERE (SELECT c.tier FROM cat c WHERE p.m LIKE c.pat ORDER BY c.ord, c.idx LIMIT 1) = ${tier}
        GROUP BY scope_id
        HAVING SUM(spend) >= ${THRESHOLDS.OUTPUT_HEAVY_MIN_SPEND_USD}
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
