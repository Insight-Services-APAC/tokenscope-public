// why(invariant): a group holds only items the person has not answered at all on that axis, so applying it never replaces a choice, a label or a split that is already there.
import type { ServerClock } from '../../shared/reports/clock'
import type { MySortResponse, SortGroup } from '../../shared/schemas/my-month'
import { hasAutomaticKind, hasKindAnswer, hasProjectAnswer, isChecked, kindOf, largest, lockedOf, monthPartsOf } from './my-session-rows'
import { suggestProjects } from './project-suggestions'
import { loadMyWork, type MyWork, type WorkItem } from './spend/my-sessions'
import { loadRepoGroups } from './untagged-worklist'

type Tx = Parameters<typeof loadMyWork>[0]

export const SORT_GROUPS_MAX = 12
const REST = 'rest'
const LARGE_MAX = 5
const LARGE_SHARE = 0.1
const KIND_SHARE = 0.7
const KIND_MIN_ITEMS = 3

interface Member {
  item: WorkItem
  usd: number
}

interface Group {
  id: string
  title: string
  detail: string
  members: Member[]
  suggested: SortGroup['suggested']
}

export interface SortLists {
  p: Group[]
  k: Group[]
  c: Group[]
}

const total = (members: readonly Member[]): number => members.reduce((a, m) => a + m.usd, 0)

const open = (work: MyWork, item: WorkItem): boolean => {
  const locked = lockedOf(work, item)
  return !item.dismissed && locked !== 'not-taggable' && locked !== 'archived' && locked !== 'ended-project'
}

const member = (item: WorkItem, parts: WorkItem['parts']): Member => ({ item, usd: parts.reduce((a, p) => a + p.usd, 0) })

const worth = (m: Member): boolean => m.usd > 0 || m.item.unpriced

// why(invariant): as the worklist: not on any project, not answered "no project", nothing frozen on an ended one.
export function waitingForProject(work: MyWork): Member[] {
  return work.items
    .filter((i) => open(work, i) && !hasProjectAnswer(i) && i.parts.every((p) => !p.frozen))
    .map((i) => member(i, i.parts))
    .filter(worth)
}

export function waitingForKind(work: MyWork): Member[] {
  return work.items
    .filter((i) => open(work, i) && !hasKindAnswer(i))
    .map((i) => member(i, monthPartsOf(i, work)))
    .filter((m) => worth(m) && monthPartsOf(m.item, work).length > 0)
}

// why(invariant): what is left unlabelled in sessions that have a label for some of their work; a group answer never touches those.
function partlyLabelled(work: MyWork): Member[] {
  return work.items
    .filter((i) => open(work, i) && hasKindAnswer(i))
    .map((i) => ({ item: i, parts: monthPartsOf(i, work).filter((p) => p.kind === null) }))
    .filter(({ parts }) => parts.length > 0)
    .map(({ item, parts }) => member(item, parts))
    .filter(worth)
}

const mainProject = (item: WorkItem): string | null => largest(item.parts, (p) => p.projectId).value

const mainKind = (item: WorkItem): string | null => largest(item.parts, (p) => p.kind).value

export function waitingForCheck(work: MyWork): Member[] {
  return work.items
    .filter((i) => open(work, i) && !isChecked(work, i) && monthPartsOf(i, work).length > 0 && hasAutomaticKind(work, i))
    .map((i) => member(i, monthPartsOf(i, work)))
    .filter(worth)
}

function byKey(members: readonly Member[], keyOf: (m: Member) => string | null): { groups: Map<string, Member[]>; left: Member[] } {
  const groups = new Map<string, Member[]>()
  const left: Member[] = []
  for (const m of members) {
    const key = keyOf(m)
    if (key === null) left.push(m)
    else groups.set(key, [...(groups.get(key) ?? []), m])
  }
  return { groups, left }
}

const nounOf = (members: readonly Member[]): string => {
  const noun = members.every((m) => m.item.source !== 'provider-day') ? 'session' : 'item'
  return members.length === 1 ? noun : `${noun}s`
}

const dayText = (day: string): string =>
  `${Number(day.slice(8, 10))} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(day.slice(5, 7)) - 1]}`

function spanText(members: readonly Member[]): string {
  const days = members.flatMap((m) => m.item.parts.map((p) => p.day)).sort()
  const [first, last] = [days[0]!, days[days.length - 1]!]
  return first === last ? dayText(first) : `${dayText(first)} to ${dayText(last)}`
}

// why(invariant): largest first, and at most SORT_GROUPS_MAX: what does not fit joins "Everything else".
export function capped(groups: Group[]): Group[] {
  const named = groups.filter((g) => g.id !== REST && g.members.length > 0).sort((a, b) => total(b.members) - total(a.members) || a.id.localeCompare(b.id))
  const rest = [...(groups.find((g) => g.id === REST)?.members ?? [])]
  const fits = named.length + (rest.length > 0 ? 1 : 0) <= SORT_GROUPS_MAX
  const kept = fits ? named : named.slice(0, SORT_GROUPS_MAX - 1)
  for (const g of named.slice(kept.length)) rest.push(...g.members)
  if (rest.length > 0) kept.push({ id: REST, title: 'Everything else', detail: 'The smaller ones', members: rest, suggested: null })
  return kept
}

function projectGroups(
  work: MyWork,
  members: Member[],
  repoGroups: Awaited<ReturnType<typeof loadRepoGroups>>,
  suggestions: Awaited<ReturnType<typeof suggestProjects>>,
): Group[] {
  const out: Group[] = []
  const repoOf = new Map(repoGroups.filter((g) => g.sessions > 1).flatMap((g) => g.session_ids.map((id) => [id, g] as const)))
  const repos = byKey(members, (m) => (m.item.source === 'session' ? (repoOf.get(m.item.id)?.repo_fingerprint ?? null) : null))
  for (const [fingerprint, list] of repos.groups) {
    const bound = repoOf.get(list[0]!.item.id)!.suggested_project
    const usable = bound && work.usable.has(bound.id) ? bound : null
    out.push({
      id: `repo:${fingerprint}`,
      title: usable ? `Work in the repository of ${usable.name}` : 'One repository with no project',
      detail: `${list.length} ${nounOf(list)} from the same repository`,
      members: list,
      suggested: usable ? { project_id: usable.id, project_name: usable.name } : null,
    })
  }
  const devices = new Map(suggestions.devices.map((s) => [s.instance_id, s]))
  const toolDays = new Map(suggestions.tool_days.map((s) => [s.tool, s]))
  const suggestionOf = (m: Member) =>
    m.item.source === 'session' ? devices.get(m.item.instanceId ?? '') : toolDays.get(m.item.parts[0]!.tool)
  const like = byKey(repos.left, (m) => suggestionOf(m)?.project_id ?? null)
  for (const [projectId, list] of like.groups) {
    const s = suggestionOf(list[0]!)!
    out.push({
      id: `like:${projectId}`,
      title: `Look like ${s.project_name}`,
      detail: 'From my earlier choices',
      members: list,
      suggested: { project_id: projectId, project_name: s.project_name },
    })
  }
  const floor = Math.max(1, total(like.left) * LARGE_SHARE)
  const large = [...like.left].filter((m) => m.usd >= floor).sort((a, b) => b.usd - a.usd).slice(0, LARGE_MAX)
  if (large.length > 0) {
    out.push({ id: 'large', title: `${large.length} large ${nounOf(large)}`, detail: spanText(large), members: large, suggested: null })
  }
  out.push({ id: REST, title: 'Everything else', detail: '', members: like.left.filter((m) => !large.includes(m)), suggested: null })
  return capped(out)
}

function kindGroups(work: MyWork, members: Member[]): Group[] {
  const month = work.items.flatMap((i) => monthPartsOf(i, work).map((p) => ({ item: i, part: p })))
  const by = byKey(members, (m) => mainProject(m.item) ?? 'none')
  return capped(
    [...by.groups].map(([projectId, list]) => {
      const labelled = month.filter((x) => x.part.projectId === (projectId === 'none' ? null : projectId) && x.part.kind !== null)
      const usd = labelled.reduce((a, x) => a + x.part.usd, 0)
      const kinds = new Map<string, number>()
      for (const x of labelled) kinds.set(x.part.kind!, (kinds.get(x.part.kind!) ?? 0) + x.part.usd)
      const [top] = [...kinds].sort((a, b) => b[1] - a[1])
      const clear = top && new Set(labelled.map((x) => x.item.id)).size >= KIND_MIN_ITEMS && top[1] >= usd * KIND_SHARE
      return {
        id: `project:${projectId}`,
        title: projectId === 'none' ? 'No project' : (work.projects.get(projectId)?.name ?? 'No project'),
        detail: usd === 0 ? 'Nothing here is labelled yet' : total(list) > usd ? 'Most of this project' : 'The rest is labelled',
        members: list,
        suggested: clear ? { kind: kindOf(work, top[0]) } : null,
      }
    }),
  )
}

function checkGroups(work: MyWork, members: Member[]): Group[] {
  const by = byKey(members, (m) => `${mainProject(m.item) ?? 'none'}:${mainKind(m.item)!}`)
  return capped(
    [...by.groups].map(([key, list]) => {
      const projectId = mainProject(list[0]!.item)
      const kind = kindOf(work, mainKind(list[0]!.item)!)
      const name = projectId ? work.projects.get(projectId)?.name : undefined
      return {
        id: `labelled:${key}`,
        title: name ?? 'No project',
        detail: `Labelled ${kind.label} for me`,
        members: list,
        suggested: { kind, ...(projectId && name ? { project_id: projectId, project_name: name } : {}) },
      }
    }),
  )
}

export async function sortLists(tx: Tx, teammateId: string, work: MyWork, clock: ServerClock): Promise<SortLists> {
  const noProject = waitingForProject(work)
  const sessions = noProject.filter((m) => m.item.source === 'session').map((m) => m.item.id)
  const [repoGroups, suggestions] = noProject.length
    ? [await loadRepoGroups(tx, teammateId, sessions.slice(0, 500), clock.now), await suggestProjects(tx, teammateId, clock.now)]
    : [[], { devices: [], tool_days: [] }]
  return {
    p: projectGroups(work, noProject, repoGroups, suggestions),
    k: kindGroups(work, waitingForKind(work)),
    c: checkGroups(work, waitingForCheck(work)),
  }
}

function shown(axis: 'p' | 'k' | 'c', g: Group): SortGroup {
  return {
    key: `${axis}|${g.id}`,
    title: g.title,
    detail: g.detail,
    sessions: g.members.length,
    items: [...g.members].sort((a, b) => b.usd - a.usd).map((m) => ({ source: m.item.source, id: m.item.id })),
    days: new Set(g.members.flatMap((m) => m.item.parts.map((p) => p.day))).size,
    usd: total(g.members).toFixed(6),
    ...(g.members.some((m) => m.item.unpriced) ? { at_least: true as const } : {}),
    suggested: g.suggested,
  }
}

export async function mySort(tx: Tx, teammateId: string, clock: ServerClock): Promise<MySortResponse> {
  const month = clock.today.slice(0, 7)
  const work = await loadMyWork(tx, teammateId, { month, clock, olderWaiting: true })
  const lists = await sortLists(tx, teammateId, work, clock)
  const partly = partlyLabelled(work)
  return {
    month,
    no_project: lists.p.map((g) => shown('p', g)),
    no_kind: lists.k.map((g) => shown('k', g)),
    check: lists.c.map((g) => shown('c', g)),
    totals: {
      no_project_usd: total(waitingForProject(work)).toFixed(6),
      no_kind_usd: total(waitingForKind(work)).toFixed(6),
      part_kind_usd: total(partly).toFixed(6),
      ...(partly.some((m) => m.item.unpriced) ? { part_kind_at_least: true as const } : {}),
      sorted: work.items.filter((i) => monthPartsOf(i, work).length > 0 && i.parts.every((p) => p.projectId !== null && p.kind !== null)).length,
    },
  }
}
