import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { conversationKeyExpr } from '../db/conversation-key'
import { capabilityOf, sourcesOfTool, type ProviderCapability } from '../../shared/usage/provider-capabilities'
import type {
  CacheStats,
  FidelitySplit,
  ModelSpend,
  QuerySourceSpend,
  SessionMatrixCell,
  SessionTokenTypeSpend,
  TokenTypeSpend,
  UsageMatrixCell,
} from '../../shared/schemas/usage'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface BreakdownCell {
  conversation_id: string
  model: string
  token_type: string
  tokens: number
  cost_usd: number
  tier2_cost_usd: number
  // why(provider): rate_card_id IS NOT NULL marks per-token-lane pricing; credit-priced Copilot rows never have one
  lane_priced: boolean | null
  // why(perf): an imported session's mark rides on the cells' one ledger read, so the activity page sends no statement for it
  backfilled?: boolean
}

interface CellRow extends Record<string, unknown> {
  conversation_id: string
  model: string
  token_type: string
  tokens: string
  cost_usd: string
  tier2_cost_usd: string
  lane_priced: boolean
  backfilled: boolean
}

export async function fetchBreakdownCells(
  tx: Tx,
  teammateId: string,
  conversationIds: string[],
  // why(perf): an OR arm that casts instance_id cannot use the session index, so an empty legacy list drops the arm
  legacyConversationIds?: string[],
): Promise<BreakdownCell[]> {
  if (conversationIds.length === 0) return []
  const inList = sql.join(
    conversationIds.map((id) => sql`${id}`),
    sql`, `,
  )
  const legacyIds = legacyConversationIds ?? conversationIds
  const legacyArm = legacyIds.length
    ? sql`OR (ar.claude_session_id IS NULL AND ar.instance_id::text IN (${sql.join(
        legacyIds.map((id) => sql`${id}`),
        sql`, `,
      )}))`
    : sql``
  const rows = await tx.execute<CellRow>(sql`
    SELECT
      ${conversationKeyExpr('ar')} AS conversation_id,
      ar.model,
      ar.token_type,
      SUM(ar.tokens)::text AS tokens,
      SUM(ar.cost_usd)::text AS cost_usd,
      COALESCE(SUM(ar.cost_usd) FILTER (WHERE ar.fidelity_tier = 'tier-2'), 0)::text AS tier2_cost_usd,
      bool_and(ar.rate_card_id IS NOT NULL) AS lane_priced,
      COALESCE(bool_or(ar.metadata->>'backfill' = 'true'), FALSE) AS backfilled
    FROM attribution_record ar
    WHERE ar.teammate_id = ${teammateId}::uuid
      AND (ar.claude_session_id IN (${inList})
           ${legacyArm})
    GROUP BY ${conversationKeyExpr('ar')}, ar.model, ar.token_type
    ORDER BY 1, ar.model, ar.token_type
  `)
  return [...rows].map((r) => ({
    conversation_id: r.conversation_id,
    model: r.model,
    token_type: r.token_type,
    tokens: Number(r.tokens),
    cost_usd: Number(r.cost_usd),
    tier2_cost_usd: Number(r.tier2_cost_usd),
    lane_priced: r.lane_priced === true,
    backfilled: r.backfilled === true,
  }))
}

const usd = (n: number) => n.toFixed(n < 0.01 && n > 0 ? 4 : 2)

export function groupCells(cells: BreakdownCell[]): Map<string, BreakdownCell[]> {
  const out = new Map<string, BreakdownCell[]>()
  for (const c of cells) {
    const list = out.get(c.conversation_id) ?? []
    list.push(c)
    out.set(c.conversation_id, list)
  }
  return out
}

export function pivotByModel(cells: BreakdownCell[]): ModelSpend[] {
  const agg = new Map<string, { tokens: number; cost: number }>()
  for (const c of cells) {
    const a = agg.get(c.model) ?? { tokens: 0, cost: 0 }
    a.tokens += c.tokens
    a.cost += c.cost_usd
    agg.set(c.model, a)
  }
  return [...agg.entries()]
    .sort((x, y) => y[1].cost - x[1].cost || y[1].tokens - x[1].tokens)
    .map(([model, a]) => ({ model, tokens: a.tokens, cost_usd: usd(a.cost) }))
}

export function pivotByTokenType(cells: BreakdownCell[]): TokenTypeSpend[] {
  const ORDER = ['input', 'output', 'cache-read', 'cache-write']
  const agg = new Map<string, { tokens: number; cost: number }>()
  for (const c of cells) {
    const a = agg.get(c.token_type) ?? { tokens: 0, cost: 0 }
    a.tokens += c.tokens
    a.cost += c.cost_usd
    agg.set(c.token_type, a)
  }
  return [...agg.entries()]
    .sort((x, y) => {
      const ix = ORDER.indexOf(x[0])
      const iy = ORDER.indexOf(y[0])
      return (ix < 0 ? ORDER.length : ix) - (iy < 0 ? ORDER.length : iy)
    })
    .map(([token_type, a]) => ({ token_type, tokens: a.tokens, cost_usd: usd(a.cost) }))
}

export function toMatrix(cells: BreakdownCell[]): UsageMatrixCell[] {
  const modelOrder = pivotByModel(cells).map((m) => m.model)
  const typeOrder = pivotByTokenType(cells).map((t) => t.token_type)
  return [...cells]
    .sort(
      (a, b) =>
        modelOrder.indexOf(a.model) - modelOrder.indexOf(b.model) ||
        typeOrder.indexOf(a.token_type) - typeOrder.indexOf(b.token_type),
    )
    .map((c) => ({
      model: c.model,
      token_type: c.token_type,
      tokens: c.tokens,
      cost_usd: usd(c.cost_usd),
    }))
}

export function fidelitySplit(cells: BreakdownCell[]): FidelitySplit {
  let total = 0
  let tier2 = 0
  for (const c of cells) {
    total += c.cost_usd
    tier2 += c.tier2_cost_usd
  }
  return { tier1_cost_usd: usd(Math.max(0, total - tier2)), tier2_cost_usd: usd(tier2) }
}

export function cacheStats(cells: BreakdownCell[]): CacheStats {
  let readTokens = 0
  let writeTokens = 0
  let inputTokens = 0
  const perModel = new Map<string, { inTok: number; inCost: number; crTok: number; crCost: number }>()
  for (const c of cells) {
    if (c.token_type === 'cache-read') readTokens += c.tokens
    if (c.token_type === 'cache-write') writeTokens += c.tokens
    if (c.token_type === 'input') inputTokens += c.tokens
    if (c.token_type === 'input' || c.token_type === 'cache-read') {
      const m = perModel.get(c.model) ?? { inTok: 0, inCost: 0, crTok: 0, crCost: 0 }
      if (c.token_type === 'input') {
        m.inTok += c.tokens
        m.inCost += c.cost_usd
      } else {
        m.crTok += c.tokens
        m.crCost += c.cost_usd
      }
      perModel.set(c.model, m)
    }
  }
  const denom = readTokens + inputTokens
  let savings: number | null = null
  for (const m of perModel.values()) {
    if (m.inTok <= 0 || m.crTok <= 0) continue
    const inputRate = m.inCost / m.inTok
    savings = (savings ?? 0) + (m.crTok * inputRate - m.crCost)
  }
  return {
    read_tokens: readTokens,
    write_tokens: writeTokens,
    input_tokens: inputTokens,
    hit_ratio: denom > 0 ? Number((readTokens / denom).toFixed(4)) : null,
    savings_usd: savings === null ? null : usd(savings),
  }
}

export function breakdownFields(cells: BreakdownCell[]): {
  models: string[]
  by_model: ModelSpend[]
  by_token_type: TokenTypeSpend[]
  advisory_cost_usd: string
} {
  const byModel = pivotByModel(cells)
  return {
    models: byModel.map((m) => m.model),
    by_model: byModel,
    by_token_type: pivotByTokenType(cells),
    advisory_cost_usd: fidelitySplit(cells).tier2_cost_usd,
  }
}

export function pricedPerLane(cells: BreakdownCell[]): boolean {
  return cells.length > 0 && cells.every((c) => c.lane_priced === true)
}

export type LanePricing = 'recorded' | 'rate-card' | 'credits' | 'whole-session'

// why(provider): Anthropic bills per token lane; Copilot bills credits per request, so only Copilot gets the credits reason.
export const LANE_NOTE_CREDITS =
  'This provider bills in credits per request, not per token lane, so this session’s cost (stated once, above) cannot be split across these lanes. The token counts are measured.'
export const LANE_NOTE_WHOLE_SESSION =
  'The cost of this session is worked out for the session as a whole, so it is not split across these lanes. The token counts are measured.'
export const LANE_NOTE_RATE_CARD =
  'Priced at the Anthropic rate card in force when this session ran, so these lane figures are indicative and may not add up exactly to the session cost above.'

export interface LaneRateLine {
  unit: string
  model: string | null
  unit_qty: number
  unit_cost_usd: number
}

export interface SessionLaneView {
  priced_per_lane: boolean
  lane_pricing: LanePricing
  lane_pricing_note: string | null
  by_token_type: SessionTokenTypeSpend[]
  matrix: SessionMatrixCell[]
  cache: CacheStats
}

const capsOfTool = (tool: string | null | undefined): ProviderCapability[] => sourcesOfTool(tool ?? null).map(capabilityOf)

// why(provider): what a session's cost means is the source's own capability: `credits-per-request` is priced by the provider per request and at the person-day, `measured` is the cost recorded per request.
export const billsCreditsPerRequest = (tool: string | null | undefined): boolean =>
  capsOfTool(tool).some((c) => c.sessionCost === 'credits-per-request')

// why(provider): only a measured Claude session has Anthropic token lanes the rate card can price.
export const repricesFromRateCard = (tool: string | null | undefined): boolean =>
  capsOfTool(tool).some((c) => c.sessionCost === 'measured' && c.family === 'claude')

// why(invariant): a session can cost a fraction of a cent (a few cheap requests); two decimals would print it as $0.00, which reads as free.
export const sessionCostText = (usd: number): string => (usd !== 0 && Math.abs(usd) < 0.005 ? usd.toFixed(6) : usd.toFixed(2))

// why(invariant): a session of a credit-billed source that carried no credits costs nothing on its own; the money sits on the person-day, so the cost cell says so instead of $0.00.
export function sessionCostNote(tool: string | null | undefined, costUsd: number): string | null {
  if (costUsd !== 0) return null
  return capsOfTool(tool).find((c) => c.sessionCost === 'credits-per-request')?.copy.sessionCostNote ?? null
}

// why(provider): a lane is priced only from a line for that exact model; the wildcard line is a placeholder for unknown models.
function repriceFromRateCard(cells: BreakdownCell[], lines: readonly LaneRateLine[]): BreakdownCell[] | null {
  if (cells.length === 0) return null
  const out: BreakdownCell[] = []
  for (const c of cells) {
    const line = lines.find((l) => l.unit === c.token_type && l.model === c.model && l.unit_qty > 0)
    if (!line) return null
    out.push({ ...c, cost_usd: (c.tokens / line.unit_qty) * line.unit_cost_usd, lane_priced: true })
  }
  return out
}

export function sessionLaneView(
  cells: BreakdownCell[],
  opts: { tool?: string | null; rateLines?: readonly LaneRateLine[] } = {},
): SessionLaneView {
  if (pricedPerLane(cells)) {
    return {
      priced_per_lane: true,
      lane_pricing: 'recorded',
      lane_pricing_note: null,
      by_token_type: pivotByTokenType(cells),
      matrix: toMatrix(cells),
      cache: cacheStats(cells),
    }
  }
  const tool = opts.tool ?? ''
  if (repricesFromRateCard(tool) && opts.rateLines) {
    const repriced = repriceFromRateCard(cells, opts.rateLines)
    if (repriced) {
      return {
        priced_per_lane: false,
        lane_pricing: 'rate-card',
        lane_pricing_note: LANE_NOTE_RATE_CARD,
        by_token_type: pivotByTokenType(repriced),
        matrix: toMatrix(repriced),
        cache: cacheStats(repriced),
      }
    }
  }
  const credits = billsCreditsPerRequest(tool)
  return {
    priced_per_lane: false,
    lane_pricing: credits ? 'credits' : 'whole-session',
    lane_pricing_note: credits ? LANE_NOTE_CREDITS : LANE_NOTE_WHOLE_SESSION,
    by_token_type: pivotByTokenType(cells).map((r) => ({ ...r, cost_usd: null })),
    matrix: toMatrix(cells).map((c) => ({ ...c, cost_usd: null })),
    cache: { ...cacheStats(cells), savings_usd: null },
  }
}

interface QuerySourceRow extends Record<string, unknown> {
  query_source: string | null
  tokens: string
  cost_usd: string
}

export async function fetchQuerySourceSplit(
  tx: Tx,
  teammateId: string,
  conversationId: string,
): Promise<QuerySourceSpend[]> {
  const rows = await tx.execute<QuerySourceRow>(sql`
    SELECT ar.query_source,
           SUM(ar.tokens)::text AS tokens,
           SUM(ar.cost_usd)::text AS cost_usd
    FROM attribution_record ar
    WHERE ar.teammate_id = ${teammateId}::uuid
      AND (ar.claude_session_id = ${conversationId}
           OR (ar.claude_session_id IS NULL AND ar.instance_id::text = ${conversationId}))
    GROUP BY ar.query_source
    ORDER BY SUM(ar.cost_usd) DESC
  `)
  return [...rows].map((r) => ({
    query_source: r.query_source,
    tokens: Number(r.tokens),
    cost_usd: usd(Number(r.cost_usd)),
  }))
}
