import { z } from 'zod'
import type { CountsTowards } from '../usage/counts-towards'

export const ACTIVITY_KINDS = ['session', 'provider-day', 'm365-session'] as const
export type ActivityKind = (typeof ACTIVITY_KINDS)[number]

export const ACTIVITY_PAGE_DEFAULT = 25
export const ACTIVITY_PAGE_MAX = 100
export const ACTIVITY_EXPORT_MAX = 5000
export const ACTIVITY_EXPORT_DEFAULT = 1000

const MIN_YEAR = 1

export function isRealUtcDay(day: string): boolean {
  if (Number(day.slice(0, 4)) < MIN_YEAR) return false
  const t = Date.parse(`${day}T00:00:00.000Z`)
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day
}

const UtcDayString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealUtcDay, { message: 'not a real calendar day' })

export const ActivityFilterQuery = z.object({
  kind: z.enum(['all', ...ACTIVITY_KINDS]).default('all'),
  tool: z.string().min(1).max(64).optional(),
  project: z.string().min(1).max(64).optional(),
  tagged: z.enum(['all', 'tagged', 'untagged']).default('all'),
  from: UtcDayString.optional(),
  to: UtcDayString.optional(),
})
export type ActivityFilters = z.infer<typeof ActivityFilterQuery>

export const ActivityListQuery = ActivityFilterQuery.extend({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().positive().max(ACTIVITY_PAGE_MAX).default(ACTIVITY_PAGE_DEFAULT),
})
export type ActivityListQuery = z.infer<typeof ActivityListQuery>

export const ActivityExportQuery = ActivityFilterQuery.extend({
  limit: z.coerce
    .number()
    .int()
    .positive()
    .max(ACTIVITY_EXPORT_MAX)
    .default(ACTIVITY_EXPORT_DEFAULT),
})
export type ActivityExportQuery = z.infer<typeof ActivityExportQuery>

export interface ActivityRowBase {
  id: string
  day: string
  tool: string
  project_id: string | null
  project_code: string | null
  project_display_name: string | null
  activity: string | null
  tokens: number | null
  cost_usd: string
  attributed: boolean
  cursor: string
  counts_towards?: CountsTowards
}

export interface ActivitySessionRow extends ActivityRowBase {
  kind: 'session'
  tokens: number
  ts_last: string
  ts_first: string
  instance_id: string | null
  // why(security): a device name stays out of every export
  device_name: string | null
  partly_ended: boolean
  ended_project_code: string | null
  models?: string[]
  by_model?: { model: string; tokens: number; cost_usd: string }[]
}

export interface ActivityProviderDayRow extends ActivityRowBase {
  kind: 'provider-day'
  dollars_incomplete?: string
  dismissed: boolean
}

export interface ActivityM365SessionRow extends ActivityRowBase {
  kind: 'm365-session'
  tokens: null
  credits: string
  dollars_incomplete?: string
  ts_first: string | null
  ts_last: string | null
  dismissed: boolean
}

export type ActivityRow = ActivitySessionRow | ActivityProviderDayRow | ActivityM365SessionRow

export interface ActivityListResponse {
  rows: ActivityRow[]
  next_cursor: string | null
  has_more: boolean
}

export const ACTIVITY_CSV_COLUMNS = [
  'kind',
  'id',
  'day',
  'when',
  'tool',
  'project_code',
  'project_display_name',
  'activity',
  'tokens',
  'cost_usd',
] as const
