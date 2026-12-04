import { z } from 'zod'
import { isRealUtcDay } from './activity'

export const SPLIT_MAX_PEOPLE = 500
export const SMALL_GROUP_MIN = 5
export const CONFIRM_EVERY_DAYS = 90
export const LAPSE_AFTER_DAYS = 30
export const END_NOTICE_DAYS = 7

export const ASSIGNMENT_STATUSES = ['waiting', 'active', 'declined', 'lapsed', 'deleted'] as const
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number]

export const USAGE_BASES = ['own-tag', 'before-basis', 'own-default', 'assigned', 'none'] as const
export type UsageBasis = (typeof USAGE_BASES)[number]

const UtcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealUtcDay, { message: 'not a real calendar day' })

const Share = z.object({
  projectId: z.string().uuid(),
  pct: z.number().int().min(1).max(100),
})

const Shares = z
  .array(Share)
  .min(1)
  .max(5)
  .superRefine((shares, ctx) => {
    const sum = shares.reduce((s, x) => s + x.pct, 0)
    if (sum !== 100) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'the percentages must add to 100' })
    if (new Set(shares.map((s) => s.projectId)).size !== shares.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'each project may appear once' })
    }
  })

const Tools = z
  .array(z.string().min(1).max(64))
  .min(1)
  .max(64)
  .nullable()
  .refine((t) => t === null || new Set(t).size === t.length, { message: 'each tool may appear once' })

const Activity = z.string().min(1).max(64).nullable()

const AssignmentFields = z
  .object({
    shares: Shares,
    people: z.array(z.string().uuid()).max(5000).default([]),
    units: z.array(z.string().uuid()).max(200).default([]),
    fromDay: UtcDay,
    toDay: UtcDay.nullable().default(null),
    tools: Tools.default(null),
    activity: Activity.default(null),
    note: z.string().max(500).nullable().default(null),
  })
  .strict()

function assignmentRules(b: z.infer<typeof AssignmentFields>, ctx: z.RefinementCtx) {
  if (b.people.length + b.units.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'name at least one person or unit', path: ['people'] })
  }
  if (new Set(b.people).size !== b.people.length || new Set(b.units).size !== b.units.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'each person and unit may appear once', path: ['people'] })
  }
  if (b.toDay !== null && b.toDay < b.fromDay) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '"to" is before "from"', path: ['toDay'] })
  }
}

export const AssignmentBody = AssignmentFields.superRefine(assignmentRules)
export type AssignmentBody = z.infer<typeof AssignmentBody>

const Version = z.number().int().min(1)

export const AssignmentUpdateBody = AssignmentFields.extend({ version: Version }).superRefine(assignmentRules)

export const AssignmentPreviewBody = AssignmentFields.extend({ assignmentId: z.string().uuid().optional() }).superRefine(
  assignmentRules,
)

export const AssignmentDecisionBody = z
  .object({
    decision: z.enum(['accept', 'decline']),
    version: Version,
    note: z.string().max(500).nullable().default(null),
  })
  .strict()
export type AssignmentDecisionBody = z.infer<typeof AssignmentDecisionBody>

export const AssignmentListQuery = z
  .object({
    view: z.enum(['all', 'mine', 'waiting']).default('all'),
    status: z
      .preprocess(
        (v) => (typeof v === 'string' ? v.split(',') : v),
        z.array(z.enum(['waiting', 'active', 'declined', 'lapsed'])).min(1).max(4),
      )
      .optional(),
    projectId: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict()

export const AssignmentEndBody = z.object({ toDay: UtcDay.optional() }).strict()

export const DefaultProjectBody = z
  .object({
    shares: Shares.nullable(),
    tool: z.string().min(1).max(64).default('*'),
  })
  .strict()
export type DefaultProjectBody = z.infer<typeof DefaultProjectBody>

export interface AssignmentShareView {
  projectId: string
  projectName: string
  pct: number
  accepted: boolean
  projectEnded: boolean
}

export interface AssignmentView {
  id: string
  status: AssignmentStatus
  replacesId: string | null
  changeId: string | null
  version: number
  shares: AssignmentShareView[]
  people: Array<{ id: string; name: string }>
  peopleCount: number
  units: Array<{ id: string; name: string }>
  coveredCount: number
  fromDay: string
  toDay: string | null
  tools: string[] | null
  activity: string | null
  note: string | null
  createdBy: { id: string; name: string; active: boolean }
  createdAt: string
  lapseAt: string | null
  confirmDue: string | null
  updating: { daysLeft: number } | null
  can: { edit: boolean; end: boolean; delete: boolean; decide: boolean; confirm: boolean }
}

export interface AssignmentPreview {
  asOf: string
  coveredCount: number
  amountsShown: boolean
  wouldCount: Array<{ projectId: string; usd: number }> | null
  staysTagged: number | null
  staysDefault: number | null
  staysAssigned: number | null
  frozen: number | null
  noPriceTools: string[]
  closedMonths: string[]
  earliestDay: string
  needsAcceptance: string[]
  outsideAuthority: number
  budget: Array<{ projectId: string; budgetUsd: number; spentUsd: number; afterUsd: number }>
}

export interface AssignmentUnitOption {
  id: string
  name: string
  regionCode: string
  depth: number
  people: number
}

export interface AssignmentOptions {
  canAssign: boolean
  orgTree: boolean
  units: AssignmentUnitOption[]
  unitsMore: boolean
  tools: string[]
  earliestDay: string
  today: string
}

export interface AssignablePerson {
  id: string
  name: string
  email: string
  unit: string
  signedIn: boolean
}

export interface AssignableProject {
  id: string
  code: string
  name: string
  regionCode: string
  runs: boolean
}

