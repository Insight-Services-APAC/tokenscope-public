import { z } from 'zod'
import { isRealUtcDay } from './activity'

export const USAGE_DAY_RANGE_DAYS = 90
export const USAGE_DAY_SESSION_CAP = 300
export const USAGE_DAY_WINDOW_MINUTES = 15

export const UsageDayQuery = z.object({
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(isRealUtcDay, { message: 'not a real calendar day' }),
})
export type UsageDayQuery = z.infer<typeof UsageDayQuery>

export interface UsageDayProjectPart {
  project_code: string | null
  project_display_name: string | null
  cost_usd: string
}

export interface UsageDayWindow {
  start_min: number
  cost_usd: string
}

export interface UsageDaySession {
  session_id: string
  device_name: string | null
  first_at: string
  last_at: string
  cost_usd: string
  // why(invariant): present when some of the session's usage on this day has no price, so its amounts are floors.
  incomplete?: true
  // why(invariant): it cost something, though its cents came out at zero, so it never reads as $0.00.
  under_cent?: true
  projects: UsageDayProjectPart[]
  windows: UsageDayWindow[]
}

export interface UsageDayResponse {
  day: string
  still_filling: boolean
  sessions: UsageDaySession[]
  total_usd: string
  // why(invariant): the day's own amount, the one the chart shows; what it holds beyond the sessions came from a provider's record.
  day_usd: string
  day_incomplete?: true
  // why(invariant): what the day holds beyond the sessions listed. With some of it unpriced it is a floor of its own, cut from the exact amounts: the difference of two floors could claim a cent that is not known.
  rest_usd: string
  truncated: boolean
}
