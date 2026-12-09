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
  projects: UsageDayProjectPart[]
  windows: UsageDayWindow[]
}

export interface UsageDayResponse {
  day: string
  still_filling: boolean
  sessions: UsageDaySession[]
  total_usd: string
  truncated: boolean
}
