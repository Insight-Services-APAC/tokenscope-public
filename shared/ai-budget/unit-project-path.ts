import { allocateCents } from '../usage/allocate-cents'
import { dayMonth, plural, usd0 } from './unit-opening'

export const ENDING_DAYS = 30
export const ENDING_MONTHS = 3
export const PATH_MONTHS = 6

export interface EndingProject {
  projectId: string
  name: string
  endsOn: string
  usageMonthlyUsd: number
  people: number
  followPeople: number
  followName: string | null
  followNamePeople: number
  followOthers: number
}

export interface UnitEnding {
  unitId: string
  today: string
  from: string
  to: string
  months: string[]
  projects: EndingProject[]
  totalMonthlyUsd: number
  totalPeople: number
}

export const PATH_GROUPS = ['tagged', 'default', 'earlier', 'none'] as const
export type PathGroup = (typeof PATH_GROUPS)[number]

export const PATH_LABEL: Record<PathGroup, string> = {
  tagged: 'Tagged by a person, repo or session',
  default: 'Default or assignment',
  earlier: 'On a project, way not recorded',
  none: 'No project',
}

export interface PathMonth {
  month: string
  partial: boolean
  totalUsd: number
  anyNone?: boolean
  mostlyRecorded?: boolean
  usd: Record<PathGroup, number>
  pct: Record<PathGroup, number> | null
}

export interface UnitProjectPath {
  unitId: string
  today: string
  settledThrough: string
  months: PathMonth[]
  sentence: string
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function monthName(month: string): string {
  return MONTH_NAMES[Number(month.slice(5, 7)) - 1] ?? month
}

// why(invariant): the named project carries only its own people; anyone placed only elsewhere is counted as more people on the other projects, so no count is credited to a project they are not on
export function followsText(p: Pick<EndingProject, 'followPeople' | 'followName' | 'followNamePeople' | 'followOthers'>): string {
  if (p.followPeople <= 0 || !p.followName) return 'Nothing set'
  const rest = Math.max(0, p.followPeople - p.followNamePeople)
  const others = plural(p.followOthers, 'other project', 'other projects')
  const more = p.followOthers <= 0 ? '' : rest > 0 ? `, and ${plural(rest, 'more person', 'more people')} on ${others}` : ` and ${others}`
  return `${plural(p.followNamePeople, 'person is', 'people are')} also on ${p.followName}${more}`
}

export function endingLead(e: Pick<UnitEnding, 'projects' | 'totalMonthlyUsd' | 'totalPeople'>): string {
  const last = e.projects.reduce((m, p) => (p.endsOn > m ? p.endsOn : m), '')
  return `${plural(e.projects.length, 'project ends', 'projects end')} by ${dayMonth(last)}. Together they carry ${usd0(e.totalMonthlyUsd)} a month of this unit's usage, from ${plural(e.totalPeople, 'person', 'people')}.`
}

// why(invariant): whole percents are laid out so each month adds to exactly 100, by largest remainder.
export function monthPercents(usd: Record<PathGroup, number>): Record<PathGroup, number> | null {
  const total = PATH_GROUPS.reduce((a, g) => a + usd[g], 0)
  if (!(total > 0)) return null
  const cents = allocateCents(PATH_GROUPS.map((g) => usd[g] / total), 1)
  return { tagged: Math.round(cents[0]! * 100), default: Math.round(cents[1]! * 100), earlier: Math.round(cents[2]! * 100), none: Math.round(cents[3]! * 100) }
}

// why(invariant): the sentence compares the newest month that has settled usage with the oldest earlier month whose way is mostly recorded (under half "way not recorded"), and gives no change when none is; every figure in it is a bar drawn in the chart.
export function pathSentence(months: readonly PathMonth[]): string {
  const withData = months.filter((m) => m.pct !== null)
  const now = withData.at(-1)
  if (!now?.pct) return 'No settled usage in the last six months, so there is nothing to compare yet.'
  const idx = months.indexOf(now)
  const earlier = withData.filter((m) => months.indexOf(m) < idx)
  const then = earlier.find((m) => m.mostlyRecorded ?? m.pct!.earlier < 50) ?? null
  const label = `${monthName(now.month)}'s usage${now.partial ? ' so far' : ''}`
  const head = `${now.pct.tagged}% of ${label} was tagged by a person, a repo or a session`
  let cmp = ''
  if (then?.pct) {
    const d = now.pct.tagged - then.pct.tagged
    cmp = d === 0 ? `, the same as in ${monthName(then.month)}` : `, ${d > 0 ? 'up' : 'down'} from ${then.pct.tagged}% in ${monthName(then.month)}`
  }
  // why(invariant): "nothing" is said only when no dollar is without a project; a share that rounds to 0% is said as under 1%
  const tail = !(now.anyNone ?? now.usd.none > 0) ? 'Nothing is left without a project.' : now.pct.none === 0 ? 'Under 1% still has no project.' : `${now.pct.none}% still has no project.`
  return `${head}${cmp}. ${tail}`
}

export function pathMonthText(m: PathMonth): string {
  if (!m.pct) return `${monthName(m.month)}${m.partial ? ' so far' : ''}: no settled usage.`
  return `${monthName(m.month)}${m.partial ? ' so far' : ''}: ${PATH_GROUPS.map((g) => `${m.pct![g]}% ${PATH_LABEL[g].toLowerCase()}`).join(', ')}.`
}
