import { z } from 'zod'
import { WORK_SOURCES } from '../work/stretch'
import { CodexPricingSchema } from '../usage/openai-surface'
import { CountsTowards } from '../usage/counts-towards'

export const TOKEN_TYPES = ['input', 'output', 'cache-read', 'cache-write'] as const
export type TokenType = (typeof TOKEN_TYPES)[number]

export const ModelSpend = z.object({
  model: z.string(),
  tokens: z.number(),
  cost_usd: z.string(),
})
export type ModelSpend = z.infer<typeof ModelSpend>

export const TokenTypeSpend = z.object({
  token_type: z.string(),
  tokens: z.number(),
  cost_usd: z.string(),
})
export type TokenTypeSpend = z.infer<typeof TokenTypeSpend>

export const UsageMatrixCell = z.object({
  model: z.string(),
  token_type: z.string(),
  tokens: z.number(),
  cost_usd: z.string(),
})
export type UsageMatrixCell = z.infer<typeof UsageMatrixCell>

export const SessionTokenTypeSpend = TokenTypeSpend.extend({
  cost_usd: z.string().nullable(),
})
export type SessionTokenTypeSpend = z.infer<typeof SessionTokenTypeSpend>

export const SessionMatrixCell = UsageMatrixCell.extend({
  cost_usd: z.string().nullable(),
})
export type SessionMatrixCell = z.infer<typeof SessionMatrixCell>

export const QuerySourceSpend = z.object({
  query_source: z.string().nullable(),
  tokens: z.number(),
  cost_usd: z.string(),
})
export type QuerySourceSpend = z.infer<typeof QuerySourceSpend>

export const CacheStats = z.object({
  read_tokens: z.number(),
  write_tokens: z.number(),
  input_tokens: z.number(),
  hit_ratio: z.number().nullable(),
  savings_usd: z.string().nullable(),
})
export type CacheStats = z.infer<typeof CacheStats>

export const FidelitySplit = z.object({
  tier1_cost_usd: z.string(),
  tier2_cost_usd: z.string(),
})
export type FidelitySplit = z.infer<typeof FidelitySplit>

export const WindowQuery = z.object({
  window: z.coerce
    .number()
    .int()
    .refine((v) => v === 30 || v === 90, 'window must be 30 or 90')
    .default(30),
})
export type WindowQuery = z.infer<typeof WindowQuery>

export const DaySpend = z.object({
  day: z.string(),
  cost_usd: z.string(),
  tokens: z.number(),
})
export type DaySpend = z.infer<typeof DaySpend>

export const ModelDaySpend = z.object({
  day: z.string(),
  model: z.string(),
  cost_usd: z.string(),
})
export type ModelDaySpend = z.infer<typeof ModelDaySpend>

export const RunRate = z.object({
  projected_month_end_usd: z.string(),
  days_elapsed: z.number(),
  days_in_month: z.number(),
  method: z.literal('linear-mtd'),
  is_projection: z.boolean(),
})
export type RunRate = z.infer<typeof RunRate>

export const AuxSplit = z.object({
  main_tokens: z.number(),
  aux_tokens: z.number(),
  unknown_tokens: z.number(),
  aux_cost_usd: z.string(),
  aux_share: z.number().nullable(),
})
export type AuxSplit = z.infer<typeof AuxSplit>

export const Finding = z.object({
  id: z.string(),
  severity: z.enum(['low', 'medium']),
  group: z.enum(['tool-mastery', 'context-management', 'session-hygiene']),
  headline: z.string(),
  evidence: z.record(z.string(), z.union([z.number(), z.string(), z.null()])),
  related_levers: z.array(z.string()),
  estimated_monthly_savings_usd: z.string().nullable(),
})
export type Finding = z.infer<typeof Finding>

export const VelocityState = z.object({
  current_week_usd: z.string(),
  trailing_mean_usd: z.string(),
  delta_pct: z.number().nullable(),
  is_flagged: z.boolean(),
  current_unpriced: z.literal(true).optional(),
  baseline_unpriced: z.literal(true).optional(),
})
export type VelocityState = z.infer<typeof VelocityState>

export const ProjectSparkDay = z.object({
  day: z.string(),
  cost_usd: z.string(),
})
export type ProjectSparkDay = z.infer<typeof ProjectSparkDay>

export const ProjectCard = z.object({
  id: z.string(),
  code: z.string(),
  display_name: z.string(),
  type: z.string(),
  // why(invariant): the caller's own role on the project; manager_name is the first current manager by name, null when there is none or they have no name.
  role: z.enum(['manager', 'member']),
  manager_name: z.string().nullable(),
  wbs_code: z.string().nullable(),
  end_date: z.string().nullable(),
  // why(invariant): end_date is exclusive, so this is the day a reader is told the project ends.
  last_day: z.string().nullable().optional(),
  ended: z.boolean(),
  member_count: z.number(),
  mtd_cost_usd: z.string(),
  assigned_usd: z.string(),
  assigned_people: z.number().int().nonnegative(),
  allocation_usd: z.string(),
  utilisation: z.number().nullable(),
  projected_exhaustion_date: z.string().nullable(),
  forecast_end_usd: z.string().nullable(),
  // why(invariant): the other people's amounts, largest first and at most five; top is the largest other person and more counts the others besides them. Mine is mine_mtd_usd.
  people_split: z.object({
    others_usd: z.array(z.string()),
    top: z.object({ name: z.string(), usd: z.string() }).nullable(),
    more: z.number(),
  }),
  velocity: VelocityState,
  mine_mtd_usd: z.string(),
  spark: z.array(ProjectSparkDay),
  ended_before_period: z.boolean().optional(),
  dollars_incomplete: z.string().optional(),
  // why(invariant): present when the month's total leaves out usage with no price: mtd_cost_usd is then a floor, read as "at least".
  lower_bound: z.literal(true).optional(),
  // why(invariant): the three agent fields appear only when the agent run cost source is on and they say something, so with it off the card is unchanged.
  agent_incomplete: z.literal(true).optional(),
  filling_estimate_usd: z.string().optional(),
  agent_still_filling: z.array(z.string()).optional(),
  totals_freshness: z
    .object({ state: z.enum(['current', 'updating', 'behind']), as_of: z.string().nullable() })
    .optional(),
})
export type ProjectCard = z.infer<typeof ProjectCard>

export const ProjectModelRow = z.object({
  key: z.string(),
  label: z.string(),
  cost_usd: z.string(),
  tokens: z.number(),
  gap_reason: z.string().nullable(),
  // why(invariant): the words for what a remainder row means, from the capability table of the source it came from; present on remainder rows only.
  note: z.string().optional(),
})
export type ProjectModelRow = z.infer<typeof ProjectModelRow>

export const MemberContribution = z.object({
  teammate_id: z.string(),
  display_name: z.string().nullable(),
  email: z.string(),
  cost_usd: z.string(),
  tokens: z.number(),
  active_days: z.number(),
  cost_per_active_day: z.string(),
  last_event: z.string().nullable(),
  lower_bound: z.literal(true).optional(),
})
export type MemberContribution = z.infer<typeof MemberContribution>

export const ActivitySlice = z.object({
  activity: z.string().nullable(),
  cost_usd: z.string(),
  tokens: z.number(),
})
export type ActivitySlice = z.infer<typeof ActivitySlice>

export const SessionTypical = z.object({
  month: z.string(),
  // why(invariant): what the session cost inside `month`, the figure its position is judged on; it is less than the session's whole cost when the session ran into another month.
  month_cost_usd: z.string(),
  // why(invariant): true only when the session's first and last events fall in different UTC months; the drawer never infers it from two cost figures, which are read a moment apart while a live session grows.
  spans_months: z.boolean(),
  sessions: z.number(),
  enough: z.boolean(),
  median_usd: z.string().nullable(),
  p90_usd: z.string().nullable(),
  position: z.enum(['above-p90', 'above-median', 'at-or-below-median']).nullable(),
  cache_write_dominates: z.boolean(),
})
export type SessionTypical = z.infer<typeof SessionTypical>

export const SessionDetail = z.object({
  codex_pricing: CodexPricingSchema.optional(),
  has_codex_thread_usage: z.literal(true).optional(),
  openai_credit_estimate: z.string().optional(),
  session_id: z.string(),
  instance_id: z.string().nullable(),
  device_name: z.string().nullable(),
  tool: z.string(),
  backfilled: z.literal(true).optional(),
  project_id: z.string().nullable(),
  project_code: z.string().nullable(),
  project_display_name: z.string().nullable(),
  activity: z.string().nullable(),
  ts_start: z.string(),
  ts_last: z.string(),
  record_count: z.number(),
  span_count: z.number(),
  tokens: z.number(),
  cost_usd: z.string(),
  cost_note: z.string().nullable().optional(),
  priced_per_lane: z.boolean(),
  lane_pricing: z.enum(['recorded', 'rate-card', 'credits', 'whole-session']),
  lane_pricing_note: z.string().nullable(),
  matrix: z.array(SessionMatrixCell),
  by_model: z.array(ModelSpend),
  by_token_type: z.array(SessionTokenTypeSpend),
  by_query_source: z.array(QuerySourceSpend),
  cache: CacheStats,
  fidelity: FidelitySplit,
  counts_towards: CountsTowards.optional(),
  typical: SessionTypical.optional(),
  // why(invariant): the whole session split by kind of work, largest first; `kind` null is what has no label, `by` null a label nobody or nothing is recorded as setting.
  by_kind: z.array(
    z.object({
      kind: z.object({ key: z.string(), label: z.string() }).nullable(),
      usd: z.string(),
      by: z.enum(WORK_SOURCES).nullable(),
    }),
  ),
})
export type SessionDetail = z.infer<typeof SessionDetail>

export const RecentWindowQuery = z.object({
  window: z.coerce
    .number()
    .int()
    .refine((v) => v === 7 || v === 30 || v === 90, 'window must be 7, 30 or 90')
    .default(30),
})
export type RecentWindowQuery = z.infer<typeof RecentWindowQuery>

export const ActivitySession = z.object({
  session_id: z.string(),
  project_code: z.string().nullable(),
  project_display_name: z.string().nullable(),
  cost_usd: z.string(),
  tokens: z.number(),
  ts_last: z.string(),
})
export type ActivitySession = z.infer<typeof ActivitySession>

export const ActivityDetail = z.object({
  activity: z.string(),
  window_days: z.number(),
  total_cost_usd: z.string(),
  total_tokens: z.number(),
  session_count: z.number(),
  by_model: z.array(ModelSpend),
  by_token_type: z.array(TokenTypeSpend),
  cache: CacheStats,
  fidelity: FidelitySplit,
  sessions: z.array(ActivitySession),
})
export type ActivityDetail = z.infer<typeof ActivityDetail>
