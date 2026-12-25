import { computed, ref, shallowRef } from 'vue'
import { apiErrorDetail } from './useApiError'
import { moveDeltas, restoreRow, withChange, type ChangeSet } from '../components/usage/session-change'
import { rowKey, rowName, SKIPPED_WORDS, sessionsQuery, isFiltered, noFilters, type Label, type SessionFilters } from '../components/usage/my-usage'
import { applyChanges, undoChanges, type Outcome } from '../components/sort/sort-changes'
import type { CubeMove } from '#shared/usage/cube'
import {
  SESSIONS_PAGE,
  type MySessionRow,
  type MySessionsResponse,
} from '#shared/schemas/my-month'

export interface ProjectOption {
  id: string
  code: string
  name: string
}

export interface Notice {
  text: string
  undo: string[]
}

// why(invariant): the most rows one read may ask for.
const PAGE_MAX = 100

export function useMySessions(args: { month: () => string | null; onMove: (move: CubeMove) => void; onChanged?: () => void; pageSize?: () => number }) {
  const filters = ref<SessionFilters>(noFilters())
  const rows = shallowRef<MySessionRow[]>([])
  const total = ref(0)
  const totalUsd = ref('0')
  const totalAtLeast = ref(false)
  const counts = ref<MySessionsResponse['counts']>({ all: 0, no_project: 0, no_kind: 0, mine: 0 })
  const loading = ref(true)
  const failure = ref<string | null>(null)
  const selected = ref<Set<string>>(new Set())
  const busy = ref<Set<string>>(new Set())
  const notice = ref<Notice | null>(null)
  const kept = ref<Map<string, MySessionRow>>(new Map())
  const size = () => args.pageSize?.() ?? SESSIONS_PAGE

  let sequence = 0
  async function read(offset: number, limit: number) {
    const seq = ++sequence
    loading.value = true
    failure.value = null
    const month = args.month()
    try {
      const res = await $fetch<MySessionsResponse>('/api/v1/me/sessions', {
        query: {
          ...(month ? { month } : {}),
          ...sessionsQuery(filters.value),
          ...(offset ? { offset } : {}),
          ...(limit === SESSIONS_PAGE ? {} : { limit }),
        },
      })
      if (seq !== sequence) return
      rows.value = offset ? [...rows.value, ...res.rows.filter((r) => !rows.value.some((o) => rowKey(o) === rowKey(r)))] : res.rows
      total.value = res.total
      totalUsd.value = res.total_usd
      totalAtLeast.value = res.at_least === true
      counts.value = res.counts
    } catch (e: unknown) {
      if (seq !== sequence) return
      failure.value = apiErrorDetail(e, 'Could not load your sessions')
      if (!offset) rows.value = []
    } finally {
      if (seq === sequence) loading.value = false
    }
  }

  const load = () => {
    selected.value = new Set()
    kept.value = new Map()
    notice.value = null
    return read(0, size())
  }
  // why(invariant): a changed row can have left the filtered list on the server, so the next page starts that many earlier; a row already shown is not added twice.
  const more = async () => {
    const moved = isFiltered(filters.value) ? kept.value.size : 0
    const limit = Math.min(PAGE_MAX, size() + moved)
    const had = rows.value.length
    let offset = Math.max(0, had - moved)
    do {
      await read(offset, limit)
      offset += limit
    } while (rows.value.length === had && offset < total.value && !failure.value)
  }
  // why(invariant): a quiet read on coming back keeps as many rows as were shown; a change in flight is left alone.
  const refresh = () => (busy.value.size ? Promise.resolve() : read(0, Math.min(PAGE_MAX, Math.max(size(), rows.value.length))))

  // why(invariant): a session partly on a project still counts as having none for the rest, which its row does not say; the counts are read again after a change.
  async function recount() {
    const seq = sequence
    const month = args.month()
    try {
      const res = await $fetch<MySessionsResponse>('/api/v1/me/sessions', { query: { ...(month ? { month } : {}), ...sessionsQuery(filters.value), limit: 1 } })
      if (seq === sequence && !busy.value.size) counts.value = res.counts
    } catch {
      // absent-ok: the estimated counts stay on screen until the next read
    }
  }

  const replace = (next: MySessionRow) => {
    rows.value = rows.value.map((r) => (rowKey(r) === rowKey(next) ? next : r))
  }

  function apply(before: MySessionRow, after: MySessionRow) {
    replace(after)
    const { move, counts: d } = moveDeltas(before, after)
    counts.value = {
      all: counts.value.all,
      no_project: Math.max(0, counts.value.no_project + d.no_project),
      no_kind: Math.max(0, counts.value.no_kind + d.no_kind),
      mine: Math.max(0, counts.value.mine + d.mine),
    }
    if (move) args.onMove(move)
  }

  function skippedText(skipped: Outcome['skipped']): string {
    return skipped
      .map((s) => {
        const row = rows.value.find((r) => rowKey(r) === rowKey(s))
        return `${row ? rowName(row) : 'One session'}: ${SKIPPED_WORDS[s.reason]}`
      })
      .join('; ')
  }

  async function send(refs: MySessionRow[], run: (refs: MySessionRow[]) => Promise<Outcome>): Promise<Outcome | null> {
    const keys = refs.map(rowKey)
    if (!keys.length || keys.some((k) => busy.value.has(k))) return null
    busy.value = new Set([...busy.value, ...keys])
    try {
      return await run(refs)
    } finally {
      busy.value = new Set([...busy.value].filter((k) => !keys.includes(k)))
    }
  }

  async function change(targets: MySessionRow[], set: ChangeSet): Promise<void> {
    const res = await send(targets, (refs) =>
      applyChanges(refs, {
        ...(set.project !== undefined ? { project_id: set.project?.id ?? null } : {}),
        ...(set.kind !== undefined ? { kind: set.kind?.label ?? null } : {}),
        ...(set.checked ? { checked: true } : {}),
      }))
    if (!res) return
    const done: string[] = []
    for (const c of res.changed) {
      const before = rows.value.find((r) => rowKey(r) === rowKey(c))
      if (!before) continue
      // why(invariant): the server undoes the last change only, so the row keeps what stood before that one.
      const next = new Map(kept.value)
      next.set(rowKey(c), before)
      kept.value = next
      apply(before, withChange(before, set))
      done.push(rowKey(c))
    }
    selected.value = new Set([...selected.value].filter((k) => !done.includes(k)))
    const said = done.length ? `${done.length} ${done.length === 1 ? 'session' : 'sessions'} changed.` : ''
    const not = res.skipped.length ? ` ${res.skipped.length} not changed. ${skippedText(res.skipped)}.` : ''
    notice.value = { text: `${said}${not}${res.failed ? ` ${res.failed}` : ''}`.trim(), undo: done }
    if (done.length) args.onChanged?.()
  }

  async function undo(keys: readonly string[]): Promise<void> {
    const targets = rows.value.filter((r) => keys.includes(rowKey(r)) && kept.value.has(rowKey(r)))
    const res = await send(targets, undoChanges)
    if (!res) return
    for (const c of res.changed) {
      const now = rows.value.find((r) => rowKey(r) === rowKey(c))
      const before = kept.value.get(rowKey(c))
      if (!now || !before) continue
      apply(now, restoreRow(now, before))
      const next = new Map(kept.value)
      next.delete(rowKey(c))
      kept.value = next
    }
    const not = res.skipped.length ? ` ${res.skipped.length} not undone. ${skippedText(res.skipped)}.` : ''
    notice.value = { text: `${res.changed.length ? 'Undone.' : ''}${not}${res.failed ? ` ${res.failed}` : ''}`.trim(), undo: [] }
    if (res.changed.length) args.onChanged?.()
  }

  const projects = ref<ProjectOption[]>([])
  const kinds = ref<Label[]>([])
  let asked = false
  // why(perf): the two lists only feed the selects, so they are read the first time the person reaches for the list.
  async function loadOptions(): Promise<void> {
    if (asked) return
    asked = true
    try {
      const [mine, types] = await Promise.all([
        $fetch<{ projects: { id: string; code: string; display_name: string }[] }>('/api/v1/me/projects'),
        $fetch<{ activity_types: { label: string }[] }>('/api/v1/me/activity-types'),
      ])
      projects.value = mine.projects.map((p) => ({ id: p.id, code: p.code, name: p.display_name }))
      kinds.value = types.activity_types.map((t) => ({ key: t.label.trim().toLowerCase(), label: t.label }))
    } catch {
      asked = false
      notice.value = { text: 'Could not load your projects and kinds of work. Try again.', undo: [] }
    }
  }

  const unverified = shallowRef<ReadonlySet<string>>(new Set())
  let unverifiedAsked = false
  // why(perf): read when a row is first opened; most people have none.
  async function loadUnverified(): Promise<void> {
    if (unverifiedAsked) return
    unverifiedAsked = true
    try {
      const res = await $fetch<{ sessions: { session_id: string }[] }>('/api/v1/me/quarantined-spend')
      unverified.value = new Set(res.sessions.map((q) => q.session_id))
    } catch {
      unverifiedAsked = false
    }
  }

  const chosen = computed(() => rows.value.filter((r) => selected.value.has(rowKey(r))))

  return { filters, rows, total, totalUsd, totalAtLeast, counts, loading, failure, selected, chosen, busy, notice, kept, projects, kinds, unverified, load, more, refresh, recount, change, undo, loadOptions, loadUnverified }
}

export type MySessions = ReturnType<typeof useMySessions>
