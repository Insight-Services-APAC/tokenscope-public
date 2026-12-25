import { completeProjectSpendByMember, type OneProjectReadOptions, type ProjectMemberSpend, type SpendWindow } from '../usage/complete-spend'
import { daysInMonthUtc, monthKeyUtc, monthRangeUtc, type MonthRangeUtc } from '../utils/period'
import { timePhase } from '../observability/request-timing'
import { usdWords } from './outlook'
import type { TeamChange, TeamMemberChange } from '../../shared/schemas/project-team-change'

type Reads = Parameters<typeof completeProjectSpendByMember>[0]

const DAY_MS = 86_400_000
export const MOVER_MIN_RISE = 0.1
export const MOVER_MIN_SHARE = 0.5

export interface CompareInput {
  startIso: string
  endIso: string
  isMonth: boolean
  monthRange: MonthRangeUtc | null
}

export interface CompareWindows {
  current: SpendWindow
  previous: SpendWindow
  days: number
  label: string
}

// why(invariant): both sides cover the same number of whole settled UTC days and neither holds the still-filling day (today), so a rise is never a half-day artefact; day 1 lines up with day 1 of the month before. A custom range has no comparison: the column is "vs last month".
export function compareWindows(win: CompareInput, settledThrough: string): CompareWindows | null {
  if (!win.isMonth || !win.monthRange) return null
  const start = Date.parse(win.startIso)
  const settledEnd = Date.parse(`${settledThrough}T00:00:00Z`) + DAY_MS
  const curEnd = Math.min(Date.parse(win.endIso), settledEnd)
  const prev = monthRangeUtc(monthKeyUtc(new Date(win.monthRange.monthStartUtc.getTime() - 1)))
  const days = Math.min(Math.round((curEnd - start) / DAY_MS), daysInMonthUtc(prev.monthStartUtc))
  if (days < 1) return null
  const prevStart = Date.parse(prev.startIso)
  return {
    current: { startIso: win.startIso, endIso: new Date(start + days * DAY_MS).toISOString() },
    previous: { startIso: prev.startIso, endIso: new Date(prevStart + days * DAY_MS).toISOString() },
    days,
    label: 'vs last month',
  }
}

const pctOf = (cur: number, prev: number): number | null => (prev > 0 ? Number((((cur - prev) / prev) * 100).toFixed(1)) : null)

export interface MemberFigure {
  teammateId: string
  displayName: string | null
  email: string
  cur: number
  prev: number
  // why(invariant): true when either side leaves out usage with no price: the difference can then come from the price alone, so it is no change.
  incomplete?: true
}

// why(invariant): the people of both sides, so a person who only spent in the earlier window still counts towards the totals a rise is measured on.
export function pairMembers(cur: readonly ProjectMemberSpend[], prev: readonly ProjectMemberSpend[]): MemberFigure[] {
  const byId = new Map<string, MemberFigure>()
  const gap = (m: ProjectMemberSpend) => (m.unpriced ? { incomplete: true as const } : {})
  for (const m of prev) byId.set(m.teammateId, { teammateId: m.teammateId, displayName: m.displayName, email: m.email, cur: 0, prev: m.costUsd, ...gap(m) })
  for (const m of cur) {
    const f = byId.get(m.teammateId)
    if (f) Object.assign(f, { cur: m.costUsd }, gap(m))
    else byId.set(m.teammateId, { teammateId: m.teammateId, displayName: m.displayName, email: m.email, cur: m.costUsd, prev: 0, ...gap(m) })
  }
  return [...byId.values()]
}

export interface Mover {
  figure: MemberFigure
  riseUsd: number
  sharePct: number
  totalPct: number
}

// why(invariant): named only when the whole team rose by 10% or more and one person is more than half of that rise; otherwise nobody is singled out. Nobody either while anyone's usage lacks a price: the rise, and each person's part in it, is then unknown.
export function largestMover(figures: readonly MemberFigure[]): Mover | null {
  if (figures.some((f) => f.incomplete)) return null
  const cur = figures.reduce((a, f) => a + f.cur, 0)
  const prev = figures.reduce((a, f) => a + f.prev, 0)
  const rise = cur - prev
  if (!(prev > 0) || !(rise > 0) || rise / prev < MOVER_MIN_RISE) return null
  let top: MemberFigure | null = null
  for (const f of figures) if (f.cur - f.prev > (top ? top.cur - top.prev : 0)) top = f
  if (!top || (top.cur - top.prev) / rise <= MOVER_MIN_SHARE) return null
  return { figure: top, riseUsd: top.cur - top.prev, sharePct: Math.round(((top.cur - top.prev) / rise) * 100), totalPct: Math.round((rise / prev) * 100) }
}

const nameOf = (f: Pick<MemberFigure, 'displayName' | 'email'>): string => f.displayName || f.email

export function moverSentence(m: Mover, windowWord: string): string {
  return `${nameOf(m.figure)} accounts for ${m.sharePct}% of the ${m.totalPct}% rise ${windowWord}, up ${usdWords(m.riseUsd)} from ${usdWords(m.figure.prev)} to ${usdWords(m.figure.cur)}.`
}

export async function loadTeamChange(
  tx: Reads,
  projectId: string,
  win: CompareInput,
  settledThrough: string,
  page: OneProjectReadOptions,
): Promise<{ change: TeamChange; figures: MemberFigure[]; mover: Mover | null }> {
  const cmp = compareWindows(win, settledThrough)
  if (!cmp) {
    return {
      change: { label: 'vs last month', days: 0, empty_reason: 'no settled day to compare yet', mover_sentence: null, mover_teammate_id: null, members: {} },
      figures: [],
      mover: null,
    }
  }
  const read: OneProjectReadOptions = { ...page, latest: false }
  const [cur, prev] = await Promise.all([
    timePhase('mp-cmp-current', () => completeProjectSpendByMember(tx, projectId, cmp.current, read)),
    timePhase('mp-cmp-previous', () => completeProjectSpendByMember(tx, projectId, cmp.previous, read)),
  ])
  const figures = pairMembers(cur, prev)
  const mover = largestMover(figures)
  const members: Record<string, TeamMemberChange> = {}
  for (const f of figures) {
    members[f.teammateId] = { previous_usd: f.prev.toFixed(2), current_usd: f.cur.toFixed(2), change_pct: f.incomplete ? null : pctOf(f.cur, f.prev), change_usd: f.incomplete ? null : (f.cur - f.prev).toFixed(2), ...(f.incomplete ? { incomplete: true as const } : {}) }
  }
  return {
    change: {
      label: cmp.label,
      days: cmp.days,
      empty_reason: null,
      // why(invariant): the sentence names the settled days its amounts cover, so it never reads against a row that includes today; on a team with one person spending this month it says nothing the row does not.
      mover_sentence: mover && figures.filter((f) => f.cur > 0).length > 1 ? moverSentence(mover, `against the first ${cmp.days} settled ${cmp.days === 1 ? 'day' : 'days'} of last month`) : null,
      mover_teammate_id: mover?.figure.teammateId ?? null,
      members,
    },
    figures,
    mover,
  }
}
