import { z } from 'zod'

export const FEEDBACK_TEXT_MAX = 2000
export const FEEDBACK_NAME_MAX = 80
export const FEEDBACK_PER_DAY = 10
export const FEEDBACK_KEEP_DAYS = 90
export const FEEDBACK_PICTURE_MAX_BYTES = 1024 * 1024
export const FEEDBACK_PICTURE_MAX_WIDTH = 1600
export const FEEDBACK_ISSUE_URL_MAX = 6000

export const FEEDBACK_KINDS = ['wrong', 'idea'] as const
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number]
export const FEEDBACK_KIND_LABELS: Record<FeedbackKind, string> = { wrong: 'Something is wrong', idea: 'I have an idea' }

export const FEEDBACK_STATES = ['new', 'noted', 'fixed', 'not-planned'] as const
export type FeedbackState = (typeof FEEDBACK_STATES)[number]
export const FEEDBACK_STATE_LABELS: Record<FeedbackState, string> = {
  new: 'New',
  noted: 'Noted',
  fixed: 'Fixed',
  'not-planned': 'Not planned',
}

export const FEEDBACK_PICTURE_TYPES = ['image/jpeg', 'image/webp'] as const

const noNul = (s: string) => !s.includes('\u0000')
const NO_NUL = 'No NUL characters'
const text = z.string().trim().min(1).max(FEEDBACK_TEXT_MAX).refine(noNul, NO_NUL)

// why(security): only a path of this site; the query and the fragment can hold names and are never taken.
const pagePath = z.string().max(300).regex(/^\/(?!\/)[^?#\s\\]*$/).refine(noNul, NO_NUL)

export const FeedbackCreateBody = z
  .object({
    kind: z.enum(FEEDBACK_KINDS),
    text,
    page_path: pagePath,
    page_name: z.string().trim().min(1).max(120).refine(noNul, NO_NUL),
    picture: z
      .object({
        type: z.enum(FEEDBACK_PICTURE_TYPES),
        base64: z.string().min(1).max(Math.ceil(FEEDBACK_PICTURE_MAX_BYTES / 3) * 4),
      })
      .strict()
      .optional(),
  })
  .strict()
export type FeedbackCreateInput = z.infer<typeof FeedbackCreateBody>

export const FeedbackMessageBody = z.object({ text }).strict()

export interface FeedbackMessage {
  id: string
  from: 'me' | 'admin' | 'sender'
  author: string
  text: string
  at: string
}

export interface MyFeedback {
  id: string
  name: string
  kind: FeedbackKind
  text: string
  state: FeedbackState
  page_name: string
  created_at: string
  has_picture: boolean
  has_issue: boolean
  messages: FeedbackMessage[]
}

export interface MyFeedbackList {
  can_send: boolean
  issues: boolean
  pictures: boolean
  left_today: number
  items: MyFeedback[]
}

export const FeedbackListQuery = z.object({
  state: z.enum(['all', 'new', 'noted', 'closed']).default('all'),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
})

export interface AdminFeedbackRow {
  id: string
  name: string
  kind: FeedbackKind
  sender: string
  page_name: string
  created_at: string
  state: FeedbackState
  has_picture: boolean
}

export interface AdminFeedbackList {
  items: AdminFeedbackRow[]
  total: number
  new_count: number
  github: FeedbackGithubTrouble | null
}

export interface FeedbackGithubTrouble {
  waiting: number
  reason: string
}

export interface AdminFeedbackDetail extends AdminFeedbackRow {
  text: string
  sender_role: string
  page_path: string
  app_version: string
  browser: string
  messages: FeedbackMessage[]
  issue_url: string | null
  issue_by_hand: boolean
  issue_note: string | null
  issue_draft: { repository: string; title: string; body: string } | null
}

export const FeedbackAnswerBody = z
  .object({ text: text.optional(), state: z.enum(FEEDBACK_STATES).optional() })
  .strict()
  .refine((b) => b.text !== undefined || b.state !== undefined, 'Nothing to save')

export const FeedbackIssueBody = z.object({ url: z.string().trim().url().max(500).nullable() }).strict()

export const FeedbackSettingsBody = z
  .object({
    enabled: z.boolean(),
    pictures: z.boolean(),
    repository: z
      .string()
      .trim()
      .max(300)
      .regex(/^https:\/\/[a-z0-9.-]+(:\d+)?\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
      .nullable(),
    issues: z.boolean(),
    app_id: z.string().trim().regex(/^[1-9]\d{0,14}$/).nullable(),
  })
  .strict()
export type FeedbackSettings = z.infer<typeof FeedbackSettingsBody>
export const FEEDBACK_SETTINGS_DEFAULT: FeedbackSettings = { enabled: true, pictures: false, repository: null, issues: false, app_id: null }

export const FeedbackConnectionBody = FeedbackSettingsBody.pick({ repository: true, app_id: true }).strict()
export type FeedbackConnectionResult = { ok: true } | { ok: false; reason: string }

export type FeedbackButton = 'send' | 'read' | 'none'

export const feedbackHref = (id: string): string => `/?feedback=${id}`
export const feedbackPictureHref = (id: string): string => `/api/v1/feedback/${id}/picture`
export const adminFeedbackHref = (id: string): string => `/admin/feedback?feedback=${id}`

export interface FeedbackNoticeFacts {
  line: string
  href: string
  wrote: string
  answer: string | null
  state: FeedbackState | null
  relatedEntityKind: 'feedback'
  relatedEntityId: string
}
