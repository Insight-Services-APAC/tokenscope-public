import { INFERRED_WORK_SOURCES } from '../../shared/work/report'
import { WORK_SOURCE_RANK, type WorkSource } from '../../shared/work/stretch'
import { toolLabel } from '../../shared/usage/surface'
import { AI_TOOL_LABEL, aiToolClassOf } from '../../shared/usage/me-ai-budget'
import { canonicalModel } from '../../shared/usage/model-key'
import { modelDisplay } from '../../shared/format/model-display'
import { BILLED_NO_MODEL_LABEL, MODEL_GAP_REASON_LABELS, PROVIDER_USAGE_MODEL_KEY, UNATTRIBUTED_MODEL_KEY } from '../../shared/reports/model-attribution'
import type { CubeKey, MySessionRow, MySessionsQuery, MySessionsResponse, ProjectBy } from '../../shared/schemas/my-month'
import type { ServerClock } from '../../shared/reports/clock'
import { itemKey, loadMyWork, nameModels, type MyWork, type Part, type WorkItem } from './spend/my-sessions'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const monthPartsOf = (item: WorkItem, work: MyWork): Part[] =>
  item.parts.filter((p) => p.day >= work.monthStartDay && p.day <= work.monthEndDay)

const sum = (parts: readonly Part[]): number => parts.reduce((a, p) => a + p.usd, 0)

// why(invariant): a model is named as the month's cube names it, so a page can pass one of the cube's models back.
const modelName = (raw: string): string => {
  const m = canonicalModel(raw)
  return m.label ?? m.key
}

const modelNames = (item: WorkItem): string[] => [...new Set(item.models.map(modelName))]

const spellings = (raw: string): string[] => [raw, canonicalModel(raw).key, modelName(raw), modelDisplay(canonicalModel(raw).key).label]

const GAP_LABELS = new Set([...Object.values(MODEL_GAP_REASON_LABELS), BILLED_NO_MODEL_LABEL].map((l) => l.toLowerCase()))

// why(invariant): the cube's "no model" entries have their own keys and labels, and they are the items that name no model.
function hasModel(item: WorkItem, want: string): boolean {
  const w = want.toLowerCase()
  if (w.startsWith(UNATTRIBUTED_MODEL_KEY) || w.startsWith(PROVIDER_USAGE_MODEL_KEY) || GAP_LABELS.has(w)) return item.models.length === 0
  return item.models.some((m) => spellings(m).some((s) => s.toLowerCase() === w))
}

export const kindOf = (work: MyWork, key: string): CubeKey => ({ key, label: work.labels.get(key) ?? key })

// why(invariant): the largest value by money, a named one before "none", and whether there were several.
export function largest(parts: readonly Part[], of: (p: Part) => string | null): { value: string | null; several: boolean } {
  const by = new Map<string | null, number>()
  for (const p of parts) by.set(of(p), (by.get(of(p)) ?? 0) + p.usd)
  const named = [...by].filter((e): e is [string, number] => e[0] !== null).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return { value: named[0]?.[0] ?? null, several: by.size > 1 }
}

// why(invariant): what was checked is remembered as the labels themselves, so a later rule that changes them drops the check without anything having to notice.
export function labelsOf(item: WorkItem): string {
  return [...new Set(item.parts.map((p) => `${p.projectId ?? ''}/${p.kind ?? ''}`))].sort().join(',')
}

export const isChecked = (work: MyWork, item: WorkItem): boolean => work.reviews.get(itemKey(item))?.checkedLabels === labelsOf(item)

// why(invariant): one meaning of "answered" for the Sort my work lists and for a change that must not overwrite an answer.
export const hasProjectAnswer = (item: WorkItem): boolean => item.parts.some((p) => p.projectId !== null || p.by === 'person')

export const hasKindAnswer = (item: WorkItem): boolean => item.parts.some((p) => p.kind !== null)

export function hasAutomaticKind(work: MyWork, item: WorkItem): boolean {
  const kind = largest(item.parts, (p) => p.kind).value
  return kind !== null && (INFERRED_WORK_SOURCES as readonly string[]).includes(kindSourceOf(work, item, kind) ?? '')
}

export function kindSourceOf(work: MyWork, item: WorkItem, kind: string): WorkSource | null {
  if (item.source !== 'session') return item.parts.some((p) => p.kind === kind && p.ownKind) ? 'person' : null
  if (work.assignments.get(item.id)?.activity?.trim().toLowerCase() === kind) return 'person'
  const sources = (work.stretches.get(item.id) ?? []).filter((s) => s.kind === kind).map((s) => s.source)
  return sources.sort((a, b) => WORK_SOURCE_RANK[b] - WORK_SOURCE_RANK[a])[0] ?? null
}

export function projectByOf(parts: readonly Part[], projectId: string | null): ProjectBy | null {
  const by = parts.filter((p) => p.projectId === projectId).sort((a, b) => b.usd - a.usd)[0]?.by
  return by === undefined || by === 'none' || by === 'unknown' ? null : by
}

export function kindSplit(work: MyWork, item: WorkItem): Array<{ kind: CubeKey | null; usd: string; by: WorkSource | null }> {
  const by = new Map<string | null, number>()
  for (const p of item.parts) by.set(p.kind, (by.get(p.kind) ?? 0) + p.usd)
  return [...by]
    .sort((a, b) => b[1] - a[1])
    .map(([kind, usd]) => ({
      kind: kind === null ? null : kindOf(work, kind),
      usd: usd.toFixed(6),
      by: kind === null ? null : kindSourceOf(work, item, kind),
    }))
}

export function lockedOf(work: MyWork, item: WorkItem): MySessionRow['locked'] {
  if (item.keptAsTotal) return 'archived'
  if (item.noRecord) return 'not-taggable'
  if (work.archivedThrough !== null && item.parts.some((p) => p.day < work.archivedThrough!)) return 'archived'
  if (item.parts.length > 0 && item.parts.every((p) => p.frozen)) return 'ended-project'
  return undefined
}

export function rowOf(work: MyWork, item: WorkItem): MySessionRow {
  const month = monthPartsOf(item, work)
  const days = item.parts.map((p) => p.day).sort()
  const project = largest(item.parts, (p) => p.projectId)
  const kind = largest(item.parts, (p) => p.kind)
  const fact = project.value === null ? undefined : work.projects.get(project.value)
  const locked = lockedOf(work, item)
  return {
    source: item.source,
    id: item.id,
    first_day: days[0]!,
    last_day: days[days.length - 1]!,
    month_usd: sum(month).toFixed(6),
    full_usd: sum(item.parts).toFixed(6),
    ...(item.unpriced ? { at_least: true as const } : {}),
    tool: largest(item.parts, (p) => p.tool).value!,
    models: modelNames(item),
    ...(item.surface ? { surface: item.surface } : {}),
    project: project.value !== null && fact ? { id: project.value, code: fact.code, name: fact.name } : null,
    project_by: projectByOf(item.parts, project.value),
    ...(project.several ? { several_projects: true as const } : {}),
    kind: kind.value === null ? null : kindOf(work, kind.value),
    kind_by: kind.value === null ? null : kindSourceOf(work, item, kind.value),
    ...(kind.several ? { several_kinds: true as const } : {}),
    checked: isChecked(work, item),
    ...(locked ? { locked } : {}),
  }
}

function dayText(day: string): string {
  return `${day} ${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`
}

function searchText(work: MyWork, item: WorkItem): string {
  const projects = item.parts.map((p) => (p.projectId ? work.projects.get(p.projectId) : undefined))
  return [
    ...projects.map((p) => (p ? `${p.code} ${p.name}` : 'no project')),
    ...item.parts.map((p) => (p.kind ? kindOf(work, p.kind).label : 'no label yet')),
    ...item.parts.map((p) => `${p.tool} ${toolLabel(p.tool)} ${AI_TOOL_LABEL[aiToolClassOf(p.tool)]} ${dayText(p.day)}`),
    item.surface?.replace('-', ' ') ?? '',
    ...item.models.flatMap(spellings),
  ]
    .join('\n')
    .toLowerCase()
}

interface Listed {
  item: WorkItem
  row: MySessionRow
  month: Part[]
}

function matches(work: MyWork, { item, month }: Listed, q: MySessionsQuery): boolean {
  if (q.project !== undefined) {
    const hit = item.parts.some((p) =>
      q.project === 'none' ? p.projectId === null : p.projectId !== null && (p.projectId === q.project || work.projects.get(p.projectId)?.code === q.project),
    )
    if (!hit) return false
  }
  // why(invariant): the pages pass the month cube's tool class, a row holds the stored tool id.
  if (q.tool !== undefined && !item.parts.some((p) => p.tool === q.tool || aiToolClassOf(p.tool) === q.tool)) return false
  if (q.model !== undefined && !hasModel(item, q.model)) return false
  if (q.kind !== undefined) {
    const want = q.kind.trim().toLowerCase()
    if (!item.parts.some((p) => (want === 'none' ? p.kind === null : p.kind === want))) return false
  }
  if (q.from_day !== undefined || q.to_day !== undefined) {
    const from = q.from_day ?? 1
    const to = q.to_day ?? 31
    if (!month.some((p) => Number(p.day.slice(8, 10)) >= from && Number(p.day.slice(8, 10)) <= to)) return false
  }
  // why(security): the text is compared in code, never built into a LIKE pattern, so % and _ are only themselves.
  return !q.q || searchText(work, item).includes(q.q.toLowerCase())
}

const SHOWN: Record<MySessionsQuery['show'], (l: Listed) => boolean> = {
  all: () => true,
  'no-project': (l) => l.month.some((p) => p.projectId === null),
  'no-kind': (l) => l.month.some((p) => p.kind === null),
  mine: (l) => l.row.project_by === 'person' || l.row.kind_by === 'person' || l.row.checked,
}

const newest = (a: Listed, b: Listed): number =>
  b.row.last_day.localeCompare(a.row.last_day) || (b.item.lastEvent ?? '').localeCompare(a.item.lastEvent ?? '') || a.row.id.localeCompare(b.row.id)

const ORDER: Record<MySessionsQuery['sort'], (a: Listed, b: Listed) => number> = {
  cost: (a, b) => sum(b.month) - sum(a.month) || newest(a, b),
  smallest: (a, b) => sum(a.month) - sum(b.month) || newest(a, b),
  newest,
}

export function listMySessions(work: MyWork, q: MySessionsQuery, month: string): MySessionsResponse {
  const found = work.items
    .map((item) => ({ item, month: monthPartsOf(item, work) }))
    .filter((l) => l.month.length > 0)
    .map((l) => ({ ...l, row: rowOf(work, l.item) }))
    .filter((l) => matches(work, l, q))
  const shown = found.filter(SHOWN[q.show]).sort(ORDER[q.sort])
  return {
    month,
    rows: shown.slice(q.offset, q.offset + q.limit).map((l) => l.row),
    total: shown.length,
    total_usd: shown.reduce((a, l) => a + sum(l.month), 0).toFixed(6),
    ...(shown.some((l) => l.item.unpriced) ? { at_least: true as const } : {}),
    counts: {
      all: found.length,
      no_project: found.filter(SHOWN['no-project']).length,
      no_kind: found.filter(SHOWN['no-kind']).length,
      mine: found.filter(SHOWN.mine).length,
    },
  }
}

// why(invariant): only a search or a model filter reads every session's models; otherwise the rows shown are named after they are picked.
export async function mySessionsPage(tx: Parameters<typeof loadMyWork>[0], teammateId: string, q: MySessionsQuery, month: string, clock: ServerClock): Promise<MySessionsResponse> {
  const work = await loadMyWork(tx, teammateId, { month, clock })
  if (q.q || q.model !== undefined) {
    await nameModels(tx, teammateId, work.items)
    return listMySessions(work, q, month)
  }
  const page = listMySessions(work, q, month)
  const byKey = new Map(work.items.map((i) => [itemKey(i), i]))
  const shown = page.rows.map((r) => byKey.get(itemKey(r))!)
  await nameModels(tx, teammateId, shown)
  return { ...page, rows: page.rows.map((r, i) => ({ ...r, models: modelNames(shown[i]!) })) }
}
