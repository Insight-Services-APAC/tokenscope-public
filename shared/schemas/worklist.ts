import { ACTIVITY_LABEL_MAX, displayText } from './display-text'
import { z } from 'zod'
import type { CopilotSurface } from '../usage/copilot-surface'

export const WORKLIST_BULK_MAX_ITEMS = 200

export const WORKLIST_LIST_LIMIT = 100

export const WORKLIST_SMALL_ITEM_USD = 0.1

export const WORKLIST_BULK_ACTIONS = ['tag', 'dismiss', 'restore'] as const
export type WorklistBulkAction = (typeof WORKLIST_BULK_ACTIONS)[number]

export const WorklistBulkBody = z
  .object({
    action: z.enum(WORKLIST_BULK_ACTIONS),
    sessions: z.array(z.string().min(1).max(256)).default([]),
    unaccounted: z.array(z.string().uuid()).default([]),
    m365_sessions: z.array(z.string().uuid()).default([]),
    project_id: z.string().uuid().nullable().optional(),
    activity: z.union([displayText(ACTIVITY_LABEL_MAX, { trim: true }), z.null()]).optional(),
    only_undecided: z.boolean().optional(),
  })
  .superRefine((b, ctx) => {
    const total = new Set(b.sessions).size + new Set(b.unaccounted).size + new Set(b.m365_sessions).size
    if (total === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [], message: 'select at least one item' })
    }
    if (total > WORKLIST_BULK_MAX_ITEMS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: `too many items in one action (max ${WORKLIST_BULK_MAX_ITEMS})`,
      })
    }
    if (b.action === 'tag') {
      const setsProject = b.project_id != null
      const setsActivity = b.activity != null && b.activity !== ''
      if (!setsProject && !setsActivity) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['project_id'],
          message: 'pick a budget and/or an activity to tag with',
        })
      }
    } else if (b.project_id !== undefined || b.activity !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['action'],
        message: `project_id / activity apply to action 'tag' only`,
      })
    }
  })
export type WorklistBulkBody = z.infer<typeof WorklistBulkBody>

export interface WorklistSession {
  session_id: string
  instance_id: string | null
  device_name: string | null
  session_first: string
  session_last: string
  first_event: string
  last_event: string
  tokens: number
  cost_usd: string
  // why(invariant): set when some of the session's usage has no price, so its cost is a floor and never reads as $0.00.
  price_incomplete?: true
  activity: string | null
  tool: string
  models?: string[]
  by_model?: { model: string; tokens: number; cost_usd: string }[]
}

export interface WorklistDay {
  id: string
  day: string
  tool: string
  cost_usd: string
  openai_credits?: string
  tokens: number
  dollars_incomplete?: string
  surface?: CopilotSurface
  surfaces_used?: CopilotSurface[]
}

export interface WorklistM365Session {
  id: string
  day: string
  tool: string
  credits: string
  cost_usd: string
  dollars_incomplete?: string
  first_at: string | null
  last_at: string | null
  assign_url: string
}

export interface WorklistRepoGroup {
  repo_fingerprint: string
  sessions: number
  session_ids: string[]
  suggested_project: { id: string; code: string; name: string } | null
}

export interface WorklistResponse {
  sessions: WorklistSession[]
  unaccounted: WorklistDay[]
  repo_groups?: WorklistRepoGroup[]
  m365_sessions?: WorklistM365Session[]
  dismissed: { sessions: WorklistSession[]; unaccounted: WorklistDay[]; m365_sessions?: WorklistM365Session[] }
}

export interface WorklistBulkResult {
  action: WorklistBulkAction
  sessions: number
  unaccounted: number
  m365_sessions?: number
  total: number
  kept_on_ended: number
  skipped_decided?: number
}

export const SUGGESTION_WINDOW_DAYS = 30
export const SUGGESTION_MIN_TAGGED = 3
export const SUGGESTION_MIN_SHARE_PCT = 70

export interface ProjectSuggestion {
  project_id: string
  project_code: string
  project_name: string
  matched: number
  of: number
}

export interface DeviceSuggestion extends ProjectSuggestion {
  instance_id: string
}

export interface ToolDaySuggestion extends ProjectSuggestion {
  tool: string
}

export interface SuggestionsResponse {
  devices: DeviceSuggestion[]
  tool_days: ToolDaySuggestion[]
}
