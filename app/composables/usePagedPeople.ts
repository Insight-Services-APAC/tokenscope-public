import { computed, ref, watch, type Ref } from 'vue'
import { useDebouncedSearch } from './useDebouncedSearch'
import type { DriverRow, PeoplePageMeta } from '#shared/reports/types'

export interface PagedList<R> {
  rows: R[]
  people?: PeoplePageMeta
}

export interface PagedPeopleResponse {
  rows: DriverRow[]
  people?: PeoplePageMeta
}

export const PEOPLE_MORE = 50
const PEOPLE_FIRST = 25

export function usePagedPeople<T extends PagedList<R>, R = DriverRow>(opts: {
  first: Ref<T | null | undefined>
  fetchPage: (params: { limit: number; after?: string; q?: string }) => Promise<T>
  keyOf?: (row: R) => string
  scopeKey?: () => string
}) {
  const keyOf = opts.keyOf ?? ((r: R) => (r as unknown as { key: string }).key)
  const dedupe = (have: R[], more: R[]): R[] => {
    const seen = new Set(have.map(keyOf))
    return [...have, ...more.filter((r) => !seen.has(keyOf(r)) && (seen.add(keyOf(r)), true))]
  }
  const rows = ref<R[]>([]) as Ref<R[]>
  const meta = ref<PeoplePageMeta | null>(null)
  const search = ref('')
  const appliedQ = ref('')
  const loadingMore = ref(false)
  const error = ref<unknown>(null)
  const reloaded = ref(false)
  let generation = 0

  function show(resp: T | null | undefined, q: string) {
    generation += 1
    rows.value = resp ? dedupe([], resp.rows) : []
    meta.value = resp?.people ?? null
    appliedQ.value = q
    loadingMore.value = false
    error.value = null
  }

  function reset(resp: T | null | undefined) {
    show(resp, '')
    search.value = ''
    reloaded.value = false
    searcher.cancel()
  }

  const searcher = useDebouncedSearch<{ q: string; resp: T }>({
    search: async (q) => ({ q, resp: await opts.fetchPage({ limit: PEOPLE_FIRST, q }) }),
    apply: ({ q, resp }) => show(resp, q),
    onError: (err) => {
      error.value = err
    },
  })

  let scope = opts.scopeKey?.()
  watch(
    opts.first,
    (resp) => {
      const now = opts.scopeKey?.()
      const sameList = opts.scopeKey !== undefined && now === scope && resp != null && meta.value != null
      scope = now
      if (!sameList) return reset(resp)
      const q = search.value.trim()
      const loaded = rows.value.length
      if (!q && loaded <= PEOPLE_FIRST) return show(resp, '')
      void reloadFromTop(Math.max(loaded, PEOPLE_FIRST), q, { quiet: true })
    },
    { immediate: true },
  )

  watch(search, (term) => {
    error.value = null
    const q = term.trim()
    if (q === appliedQ.value) {
      searcher.cancel()
      return
    }
    if (!q) {
      reset(opts.first.value)
      return
    }
    searcher.run(q)
  })

  const searchPending = computed(() => search.value.trim() !== appliedQ.value)

  async function loadMore(): Promise<void> {
    const cursor = meta.value?.nextCursor
    if (!cursor || loadingMore.value || searchPending.value) return
    const gen = generation
    const q = appliedQ.value
    const before = meta.value
    loadingMore.value = true
    try {
      const resp = await opts.fetchPage({ limit: PEOPLE_MORE, after: cursor, ...(q ? { q } : {}) })
      if (gen !== generation) return
      if (before && resp.people && moved(before, resp.people)) {
        await reloadFromTop(rows.value.length + PEOPLE_MORE, q)
        return
      }
      rows.value = dedupe(rows.value, resp.rows)
      meta.value = resp.people ?? null
      error.value = null
    } catch (err) {
      if (gen === generation) error.value = err
    } finally {
      if (gen === generation) loadingMore.value = false
    }
  }

  async function reloadFromTop(target: number, q: string, opts2: { quiet?: boolean } = {}): Promise<void> {
    const gen = ++generation
    try {
      let resp = await opts.fetchPage({ limit: PEOPLE_FIRST, ...(q ? { q } : {}) })
      if (gen !== generation) return
      let acc = dedupe([], resp.rows)
      let firstMeta = resp.people ?? null
      while (acc.length < target && resp.people?.nextCursor) {
        resp = await opts.fetchPage({ limit: PEOPLE_MORE, after: resp.people.nextCursor, ...(q ? { q } : {}) })
        if (gen !== generation) return
        if (firstMeta && resp.people && moved(firstMeta, resp.people)) break
        acc = dedupe(acc, resp.rows)
        firstMeta = resp.people ?? firstMeta
      }
      rows.value = acc
      meta.value = firstMeta
      appliedQ.value = q
      if (!opts2.quiet) reloaded.value = true
      error.value = null
    } catch (err) {
      if (gen === generation) error.value = err
    } finally {
      if (gen === generation) loadingMore.value = false
    }
  }

  function retry(): void {
    error.value = null
    const q = search.value.trim()
    if (q !== appliedQ.value) {
      if (q) searcher.run(q)
      else reset(opts.first.value)
      return
    }
    void loadMore()
  }

  function setSearch(term: string): void {
    search.value = term
  }

  return { rows, meta, search, setSearch, appliedQ, searchPending, loadMore, loadingMore, retry, error, reloaded }
}

export type PagedPeopleOf<R> = ReturnType<typeof usePagedPeople<PagedList<R>, R>>
export type PagedPeople = PagedPeopleOf<DriverRow>

function moved(a: PeoplePageMeta, b: PeoplePageMeta): boolean {
  return (
    a.total !== b.total ||
    a.matched !== b.matched ||
    Math.abs(a.totalUsd - b.totalUsd) > 0.005 ||
    (a.checksum !== undefined && b.checksum !== undefined && a.checksum !== b.checksum)
  )
}

