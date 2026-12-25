// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useMySessions } from '../../../app/composables/useMySessions'
import { rowKey } from '../../../app/components/usage/my-usage'
import type { MySessionRow } from '../../../shared/schemas/my-month'
import { sessionRow, sessionsResponse } from '../../helpers/my-usage'

const A = { id: '9a1e0000-0000-4000-8000-00000000000a', code: 'A', name: 'Project A' }
const B = { id: '9a1e0000-0000-4000-8000-00000000000b', code: 'B', name: 'Project B' }
interface Call { url: string; query?: Record<string, unknown>; body?: { items: unknown[]; set?: Record<string, unknown> } }

function start(rows: MySessionRow[], answer: (c: Call, n: number) => unknown = () => undefined, total = rows.length) {
  const calls: Call[] = []
  const onChanged = vi.fn()
  vi.stubGlobal('$fetch', vi.fn(async (url: string, opts: Omit<Call, 'url'> = {}) => {
    const c = { url, ...opts }
    calls.push(c)
    const own = answer(c, calls.length)
    if (own !== undefined) return own
    if (url === '/api/v1/me/sessions') return sessionsResponse(rows, { total })
    return { changed: c.body!.items, skipped: [] }
  }))
  return { s: useMySessions({ month: () => null, onMove: vi.fn(), onChanged }), calls, onChanged }
}
afterEach(() => vi.unstubAllGlobals())

describe('the session list: changing and undoing', () => {
  it('undoes to what stood before the last change, as the server does', async () => {
    const { s } = start([{ ...sessionRow(1), project: null, project_by: null }])
    await s.load()
    await s.change([s.rows.value[0]!], { project: A })
    await s.change([s.rows.value[0]!], { project: B })
    await s.undo([rowKey(s.rows.value[0]!)])
    expect(s.rows.value[0]!.project).toEqual(A)
  })

  it('takes the check off when a label changes, and keeps it when the change is a check', async () => {
    const { s } = start([{ ...sessionRow(1), checked: true }])
    await s.load()
    await s.change([s.rows.value[0]!], { project: B, checked: true })
    expect(s.rows.value[0]!.checked).toBe(true)
    await s.change([s.rows.value[0]!], { project: A })
    expect(s.rows.value[0]!.checked).toBe(false)
  })

  it('sends more than 200 in parts, and keeps what was done when a later part fails', async () => {
    const rows = Array.from({ length: 210 }, (_, i) => sessionRow(i + 1))
    const { s, calls } = start(rows, (c) => {
      if (c.url.endsWith('/changes') && c.body!.items.length === 10) throw new Error('down')
      return undefined
    })
    await s.load()
    await s.change(s.rows.value, { project: B })
    expect(calls.filter((c) => c.url.endsWith('/changes')).map((c) => c.body!.items.length)).toEqual([200, 10])
    expect(s.rows.value.filter((r) => r.project?.code === 'B').length).toBeGreaterThanOrEqual(200)
    expect(s.notice.value!.text).toMatch(/^200 sessions changed\. .+/)
  })

  it('says it changed, so the page can read the true counts', async () => {
    const { s, calls, onChanged } = start([sessionRow(1)], (c) => (c.query?.limit === 1 ? sessionsResponse([sessionRow(1)], { counts: { all: 9, no_project: 4, no_kind: 3, mine: 2 } }) : undefined))
    await s.load()
    await s.change([s.rows.value[0]!], { project: B })
    expect(onChanged).toHaveBeenCalledOnce()
    await s.recount()
    expect(calls.at(-1)!.query).toMatchObject({ limit: 1 })
    expect(s.counts.value).toEqual({ all: 9, no_project: 4, no_kind: 3, mine: 2 })
  })

  it('never asks for more than 100 rows, and goes on until it shows a new one', async () => {
    const all = Array.from({ length: 260 }, (_, i) => sessionRow(i + 1))
    const { s, calls } = start([], (c) => {
      if (c.url !== '/api/v1/me/sessions') return undefined
      const offset = Number(c.query?.offset ?? 0)
      return sessionsResponse(all.slice(offset, offset + (offset ? Number(c.query?.limit ?? 15) : 150)), { total: 260 })
    })
    s.filters.value = { ...s.filters.value, show: 'no-project' }
    await s.load()
    await s.change(s.rows.value, { checked: true })
    await s.more()
    expect(s.rows.value.length).toBeGreaterThan(150)
    expect(Math.max(...calls.map((c) => Number(c.query?.limit ?? 0)))).toBeLessThanOrEqual(100)
  })
})
