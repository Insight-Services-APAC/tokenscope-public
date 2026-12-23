import { z } from 'zod'
import type { ProviderSurfaceAdapter } from './lanes'

export const CODEX_TOOL = 'codex'
export const CODEX_LABEL = 'OpenAI Codex'
export const OPENAI_LANE = 'openai'
export const CODEX_THREAD_QUERY_SOURCE = 'codex-thread-usage'
export const CODEX_MIXED_MODELS = 'codex-mixed-models'

export function codexLowerBoundUsd(usd: number): number {
  return Math.floor(Math.round(usd * 1_000_000) / 10_000) / 100
}

// why(invariant): "at least" is a floor, so a lower-bound share of a budget is rounded down to the whole percent (10.6% is 10, 29.99999% is 29), worked in whole cents so binary floating point can neither lift nor drop it.
export function codexLowerBoundPct(usd: number, budgetUsd: number): number {
  return Math.floor((Math.round(codexLowerBoundUsd(usd) * 100) * 100) / Math.round(budgetUsd * 100))
}
export const CodexCostSourceSchema = z.enum(['native-usd', 'estimated-usd'])
export type CodexCostSource = z.infer<typeof CodexCostSourceSchema>

export const CodexPricingSchema = z.enum([
  'estimated', 'partial-estimate', 'rate-unavailable', 'native-usd', 'estimated-usd',
  'mixed', 'partial-reported',
])
export type CodexPricing = z.infer<typeof CodexPricingSchema>

export const CODEX_PRICING_LABEL: Record<CodexPricing, string> = {
  'native-usd': 'Codex-reported usage',
  'estimated-usd': 'Codex-estimated usage',
  estimated: 'Rate-card estimate',
  'partial-estimate': 'Partial rate-card estimate',
  'rate-unavailable': 'Unavailable',
  'mixed': 'Combined Codex and estimated usage',
  'partial-reported': 'Some Codex usage is unpriced',
}

export interface CodexProviderRemainder {
  source: 'api-reconciled'
  cost_usd: string | null
  credits: string | null
  tokens: number | null
}

export const OPENAI_BILL_OTHER = 'openai-other'
export const OPENAI_BILL_UNSPLIT = 'openai-unsplit'
export const OPENAI_BILL_UNMATCHED = 'openai-unmatched'
// why(invariant): the products a line of OpenAI's bill can carry (migration 0275).
export const OPENAI_BILL_PRODUCTS = [CODEX_TOOL, OPENAI_BILL_OTHER, OPENAI_BILL_UNSPLIT, OPENAI_BILL_UNMATCHED] as const

export const OPENAI_BILL_LABELS: Readonly<Record<string, string>> = {
  [OPENAI_BILL_OTHER]: 'OpenAI (other products)',
  [OPENAI_BILL_UNSPLIT]: 'OpenAI (product not given)',
  [OPENAI_BILL_UNMATCHED]: 'OpenAI (not matched to a person)',
}

// why(invariant): the same products inside OpenAI's own row, where its name is already said.
export const OPENAI_BILL_ROW_LABELS: Readonly<Record<(typeof OPENAI_BILL_PRODUCTS)[number], string>> = {
  [CODEX_TOOL]: 'Codex',
  [OPENAI_BILL_OTHER]: 'ChatGPT and Work',
  [OPENAI_BILL_UNSPLIT]: 'Product not given',
  [OPENAI_BILL_UNMATCHED]: 'Not matched to a person',
}

export const openaiSurfaceAdapter = {
  provider: OPENAI_LANE,
  lanes: [{ id: OPENAI_LANE, label: CODEX_LABEL, tools: [CODEX_TOOL] }],
} as const satisfies ProviderSurfaceAdapter

export const UNPRICED_USAGE_NOTE = 'some usage has no price yet'
