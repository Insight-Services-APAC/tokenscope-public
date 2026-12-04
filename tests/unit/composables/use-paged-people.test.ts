import { describe, it, expect, vi, afterEach } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { usePagedPeople, type PagedPeopleResponse } from '../../../app/composables/usePagedPeople'
import type { DriverRow, PeoplePageMeta } from '#shared/reports/types'

const row = (key: string): DriverRow => ({ key, label: key, usd: 1, sharePct: 0, spendClass: 'indicative' })
const meta = (over: Partial<PeoplePageMeta> = {}): PeoplePageMeta => ({
  total: 100, totalUsd: 100, matched: 100, restUsd: 75, nextCursor: 'c25', ...over,
})
const resp = (keys: string[], m: Partial<PeoplePageMeta> = {}): PagedPeopleResponse => ({ rows: keys.map(row), people: meta(m) })

afterEach(() => vi.useRealTimers())

function setup(fetchPage: (p: { limit: number; after?: string; q?: string }) => Promise<PagedPeopleResponse>) {
  const first = ref<PagedPeopleResponse | null>(resp(['a', 'b']))
  const scope = effectScope()
  const list = scope.run(() => usePagedPeople({ first, fetchPage }))!
  return { first, list, scope }
}

describe('usePagedPeople', () => {
  it('starts from the first page and appends the next one from its cursor', async () => {
    const fetchPage = vi.fn(async () => resp(['c', 'd'], { restUsd: 0, nextCursor: null }))
    const { list } = setup(fetchPage)
    expect(list.rows.value.map((r) => r.key)).toEqual(['a', 'b'])
    await list.loadMore()
    expect(fetchPage).toHaveBeenCalledWith({ limit: 50, after: 'c25' })
    expect(list.rows.value.map((r) => r.key)).toEqual(['a', 'b', 'c', 'd'])
    expect(list.meta.value?.nextCursor).toBeNull()
    await list.loadMore()
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('a new first page resets the list and drops a page in flight for the old one', async () => {
    let release!: (r: PagedPeopleResponse) => void
    const fetchPage = vi.fn(() => new Promise<PagedPeopleResponse>((r) => (release = r)))
    const { first, list } = setup(fetchPage)
    const loading = list.loadMore()
    first.value = resp(['x'])
    await nextTick()
    release(resp(['stale']))
    await loading
    expect(list.rows.value.map((r) => r.key)).toEqual(['x'])
  })

  it('a search replaces the rows after a pause, and clearing it returns to the first page', async () => {
    vi.useFakeTimers()
    const fetchPage = vi.fn(async (p: { q?: string }) => resp([`hit-${p.q}`], { matched: 1, restUsd: null, nextCursor: null }))
    const { list } = setup(fetchPage)
    list.search.value = 'ann'
    await nextTick()
    expect(fetchPage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(300)
    expect(fetchPage).toHaveBeenCalledWith({ limit: 25, q: 'ann' })
    expect(list.rows.value.map((r) => r.key)).toEqual(['hit-ann'])
    expect(list.meta.value?.restUsd).toBeNull()
    list.search.value = ''
    await nextTick()
    expect(list.rows.value.map((r) => r.key)).toEqual(['a', 'b'])
  })

  it('a failed search leaves the box ahead of the rows: no "more" from the old list, and retry runs the search again', async () => {
    vi.useFakeTimers()
    let fail = true
    const fetchPage = vi.fn(async (p: { q?: string; after?: string }) => {
      if (fail) throw new Error('down')
      return resp([`hit-${p.q}`], { matched: 1, restUsd: null, nextCursor: null })
    })
    const { list } = setup(fetchPage)
    list.search.value = 'ann'
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    expect(list.error.value).toBeInstanceOf(Error)
    expect(list.searchPending.value).toBe(true)
    expect(list.rows.value.map((r) => r.key)).toEqual(['a', 'b'])
    await list.loadMore()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    fail = false
    list.retry()
    await vi.advanceTimersByTimeAsync(300)
    expect(list.rows.value.map((r) => r.key)).toEqual(['hit-ann'])
    expect(list.searchPending.value).toBe(false)
  })

  it('clearing a search while "Show 50 more" is in flight drops the late page (no rows 76-125 after 1-25)', async () => {
    vi.useFakeTimers()
    let release!: (r: PagedPeopleResponse) => void
    const fetchPage = vi.fn((p: { q?: string; after?: string }) =>
      p.after ? new Promise<PagedPeopleResponse>((r) => (release = r)) : Promise.resolve(resp([`hit-${p.q}`], { matched: 1, restUsd: null, nextCursor: null })),
    )
    const { list } = setup(fetchPage)
    const loading = list.loadMore()
    list.search.value = 'a'
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    list.search.value = ''
    await nextTick()
    expect(list.loadingMore.value).toBe(false)
    release(resp(['late'], { restUsd: 0, nextCursor: null }))
    await loading
    expect(list.rows.value.map((r) => r.key)).toEqual(['a', 'b'])
  })

  it('figures that moved between pages reload the list from the top instead of stitching', async () => {
    const fetchPage = vi.fn(async (p: { after?: string }) =>
      p.after === undefined
        ? resp(['a2', 'b2'], { totalUsd: 120, nextCursor: 'c2' })
        : p.after === 'c25'
          ? resp(['c'], { totalUsd: 120 })
          : resp(['c2x'], { totalUsd: 120, restUsd: 0, nextCursor: null }),
    )
    const { list } = setup(fetchPage)
    await list.loadMore()
    expect(list.reloaded.value).toBe(true)
    expect(list.rows.value.map((r) => r.key)).toEqual(['a2', 'b2', 'c2x'])
    expect(list.meta.value?.totalUsd).toBe(120)
  })

  it('money that moved BETWEEN people (same count, same total) also reloads from the top', async () => {
    const first = ref<PagedPeopleResponse | null>(resp(['a', 'b'], { checksum: '111' }))
    const fetchPage = vi.fn(async (p: { after?: string }) =>
      p.after === 'c25'
        ? resp(['c'], { checksum: '222' })
        : p.after === undefined
          ? resp(['b', 'a'], { checksum: '222', nextCursor: 'c2' })
          : resp(['c'], { checksum: '222', restUsd: 0, nextCursor: null }),
    )
    const scope = effectScope()
    const list = scope.run(() => usePagedPeople({ first, fetchPage }))!
    await list.loadMore()
    expect(list.reloaded.value).toBe(true)
    expect(list.rows.value.map((r) => r.key)).toEqual(['b', 'a', 'c'])
  })

  it('a repeated person is never appended twice', async () => {
    const { list } = setup(async () => resp(['b', 'c'], { restUsd: 0, nextCursor: null }))
    await list.loadMore()
    expect(list.rows.value.map((r) => r.key)).toEqual(['a', 'b', 'c'])
  })

  it('a failed page keeps the rows and reports the error', async () => {
    const { list } = setup(async () => {
      throw new Error('boom')
    })
    await list.loadMore()
    expect(list.rows.value.map((r) => r.key)).toEqual(['a', 'b'])
    expect(list.error.value).toBeInstanceOf(Error)
  })
})
