import { z } from 'zod'
import type { WorkSource } from '../work/stretch'
import { ACTIVITY_LABEL_MAX, displayText } from './display-text'

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/

export const MyMonthQuery = z.object({ month: z.string().regex(MONTH).optional() })
export type MyMonthQuery = z.infer<typeof MyMonthQuery>

export interface CubeKey {
  key: string
  label: string
}

export interface CubeProject extends CubeKey {
  ended?: true
}

// why(invariant): positions into the cube's own lists; -1 is "none" (no project, no kind of work, a person who may not be named). Usage with no price yet is a cell of 0, so it is never lost.
export type CubeCell = [axis: number, project: number, tool: number, model: number, kind: number, person: number, usd: number]

// why(perf): one cube answers every breakdown of a page, so picking a tab or a row asks the server for nothing. `foldCube` in shared/usage/cube.ts is the only thing that adds it up.
export interface SpendCube {
  axis: 'day' | 'month'
  // why(invariant): UTC days (YYYY-MM-DD) or months (YYYY-MM), oldest first, with no gaps; `partial` names the one still filling.
  points: string[]
  partial: string | null
  projects: CubeProject[]
  tools: CubeKey[]
  models: CubeKey[]
  kinds: CubeKey[]
  people: CubeKey[]
  cells: CubeCell[]
  // why(invariant): tools holding usage with no price yet, so any total that includes one is "at least".
  unpriced_tools: number[]
}

export interface MyMonthResponse {
  month: string
  is_current: boolean
  today: string
  settled_through: string
  first_month: string | null
  cube: SpendCube
  previous: { month: string; days: number[]; at_least: boolean } | null
}

export interface MyMonthsResponse {
  today: string
  cube: SpendCube
}

export type RealCostState = 'flat' | 'charged' | 'free' | 'unknown'

// why(invariant): what a person really cost is their own flat plans and seats plus use billed to them; a pool shared by the enterprise is never a personal cost.
export interface RealCost {
  differs: boolean
  total_usd: string
  flat_usd: string
  charged_usd: string
  at_least: boolean
  licences: Array<{
    key: string
    label: string
    how: string
    full_price_usd: string | null
    cost_usd: string | null
    state: RealCostState
  }>
  projects: Array<{ code: string; name: string; usd: string }>
}

export type RealCostSummary = Pick<RealCost, 'differs' | 'total_usd' | 'at_least'>

export interface MyProjectPart {
  code: string
  name: string
  // why(invariant): 'none' is a project with use this month that the person is not a member of today.
  role: 'manager' | 'member' | 'none'
  used_usd: string
  at_least: boolean
  // why(invariant): null when the project has no budget; equal_split when nobody set an amount for this person.
  part_usd: string | null
  equal_split: boolean
}

export const SESSION_SHOW = ['all', 'no-project', 'no-kind', 'mine'] as const
export const SESSION_SORT = ['cost', 'newest', 'smallest'] as const
export const SESSION_SOURCES = ['session', 'provider-day', 'm365-session'] as const
export const SESSIONS_PAGE = 15
export const SESSIONS_CHANGE_MAX = 200

export const MySessionsQuery = MyMonthQuery.extend({
  q: z.string().trim().max(120).optional(),
  project: z.string().min(1).max(120).optional(),
  tool: z.string().min(1).max(64).optional(),
  kind: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(160).optional(),
  show: z.enum(SESSION_SHOW).default('all'),
  from_day: z.coerce.number().int().min(1).max(31).optional(),
  to_day: z.coerce.number().int().min(1).max(31).optional(),
  sort: z.enum(SESSION_SORT).default('cost'),
  offset: z.coerce.number().int().min(0).max(20_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(SESSIONS_PAGE),
})
export type MySessionsQuery = z.infer<typeof MySessionsQuery>

export type ProjectBy = 'person' | 'repo' | 'default' | 'assignment'

export interface MySessionRow {
  source: (typeof SESSION_SOURCES)[number]
  id: string
  first_day: string
  last_day: string
  // why(invariant): the part of the cost inside the month, so the rows add up to the month; full_usd is the whole session.
  month_usd: string
  full_usd: string
  at_least?: true
  tool: string
  models: string[]
  surface?: string
  project: { id: string; code: string; name: string } | null
  project_by: ProjectBy | null
  several_projects?: true
  kind: CubeKey | null
  kind_by: WorkSource | null
  several_kinds?: true
  checked: boolean
  // why(invariant): a day already archived or a project the person has left cannot be changed; the reason is shown, never a silent refusal.
  // why(invariant): `not-taggable` is usage the provider reports with no record to label.
  locked?: 'archived' | 'ended-project' | 'not-member' | 'not-taggable'
}

export interface MySessionsResponse {
  month: string
  rows: MySessionRow[]
  total: number
  total_usd: string
  // why(invariant): some of the listed sessions hold usage with no price yet.
  at_least?: true
  counts: { all: number; no_project: number; no_kind: number; mine: number }
}

export const SessionRef = z.object({ source: z.enum(SESSION_SOURCES), id: z.string().min(1).max(256) })
export type SessionRef = z.infer<typeof SessionRef>

export interface SessionBefore {
  project_id: string | null
  no_project: boolean
  activity: string | null
  checked: boolean
}

export const SessionChangesBody = z
  .object({
    items: z.array(SessionRef).min(1).max(SESSIONS_CHANGE_MAX),
    // why(invariant): for a list read earlier: an item answered since on an axis being set is skipped, never overwritten.
    only_unset: z.boolean().optional(),
    set: z
      .object({
        project_id: z.string().uuid().nullable().optional(),
        kind: displayText(ACTIVITY_LABEL_MAX, { trim: true }).nullable().optional(),
        checked: z.literal(true).optional(),
      })
      .strict(),
  })
  .strict()
  .refine((b) => Object.keys(b.set).length > 0, { message: 'Say what to change.' })
export type SessionChangesBody = z.infer<typeof SessionChangesBody>

export type ChangeSkipped = 'archived' | 'ended-project' | 'not-member' | 'not-yours' | 'set-by-you-in-part' | 'not-taggable' | 'changed-since'

export interface SessionChangesResponse {
  changed: Array<SessionRef & { before: SessionBefore }>
  skipped: Array<SessionRef & { reason: ChangeSkipped }>
}

// why(security): POST sessions/changes/undo names only items: what is restored is what the server kept, never a `before` the client sends.
export const SessionUndoBody = z
  .object({ items: z.array(SessionRef).min(1).max(SESSIONS_CHANGE_MAX) })
  .strict()
export type SessionUndoBody = z.infer<typeof SessionUndoBody>

export interface SortGroup {
  // why(invariant): names the group to the screen only; applying one sends its items, so nothing that arrived since the list was read is changed.
  key: string
  // why(invariant): largest first; more than SESSIONS_CHANGE_MAX are sent in chunks.
  items: SessionRef[]
  title: string
  detail: string
  sessions: number
  days: number
  usd: string
  at_least?: true
  suggested: { project_id?: string; project_name?: string; kind?: CubeKey } | null
}

export interface MySortResponse {
  month: string
  no_project: SortGroup[]
  no_kind: SortGroup[]
  check: SortGroup[]
  totals: { no_project_usd: string; no_kind_usd: string; part_kind_usd: string; part_kind_at_least?: true; sorted: number }
}
