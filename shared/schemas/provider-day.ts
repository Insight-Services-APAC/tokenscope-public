import { z } from 'zod'
import { CountsTowards } from '../usage/counts-towards'

export const PROVIDER_DAY_TOKEN_LANES = ['input', 'output', 'cache-read', 'cache-write'] as const
export type ProviderDayTokenLane = (typeof PROVIDER_DAY_TOKEN_LANES)[number]

// why(provider): Copilot reports credits at day grain with no model-level money, so those rows carry no model.
export const PROVIDER_DAY_NULL_MODEL_REASONS = [
  'provider-reports-day-grain',
  'provider-carried-no-model',
  'awaiting-provider-detail',
  'retired',
] as const
export const ProviderDayNullModelReason = z.enum(PROVIDER_DAY_NULL_MODEL_REASONS)
export type ProviderDayNullModelReason = z.infer<typeof ProviderDayNullModelReason>

export const ProviderDayModelSpend = z.object({
  model: z.string().nullable(),
  cost_usd: z.string().nullable(),
  tokens: z.number().nullable(),
  requests: z.number().nullable(),
  null_model_reason: ProviderDayNullModelReason.nullable(),
})
export type ProviderDayModelSpend = z.infer<typeof ProviderDayModelSpend>

export const ProviderDayLaneSpend = z.object({
  token_type: z.string(),
  tokens: z.number(),
})
export type ProviderDayLaneSpend = z.infer<typeof ProviderDayLaneSpend>

export const ProviderDayDetail = z.object({
  id: z.string(),
  day: z.string(),
  tool: z.string(),

  project_id: z.string().nullable(),
  project_code: z.string().nullable(),
  project_display_name: z.string().nullable(),
  activity: z.string().nullable(),
  dismissed: z.boolean(),

  unallocated_cost_usd: z.string(),
  unallocated_tokens: z.number(),

  provider_cost_usd: z.string().nullable(),
  tokens: z.number(),
  requests: z.number(),
  web_search_requests: z.number().nullable(),

  source_count: z.number(),

  detail_state: z.enum(['observed', 'awaiting-provider-detail', 'retired']),
  detail_note: z.string().nullable().optional(),

  by_model: z.array(ProviderDayModelSpend),
  by_token_type: z.array(ProviderDayLaneSpend),
  counts_towards: CountsTowards.optional(),
})
export type ProviderDayDetail = z.infer<typeof ProviderDayDetail>
