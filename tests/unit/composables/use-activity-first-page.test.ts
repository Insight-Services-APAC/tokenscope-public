import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useActivityFirstPage } from '../../../app/composables/useActivityFirstPage'

type Call = { url: string; key: string; query: Record<string, unknown>; immediate: boolean }

function stubRouteAndFetch(path: string, query: Record<string, string> = {}): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('useRoute', () => ({ path, query }))
  vi.stubGlobal('useFetch', (url: string, opts: Omit<Call, 'url'>) => {
    calls.push({ url, key: opts.key, query: opts.query, immediate: opts.immediate })
    return {}
  })
  return calls
}

beforeEach(() => {
  vi.unstubAllGlobals()
})

describe('useActivityFirstPage: one entry for the page and its card', () => {
  it('the page starts it; the card joins the same key and query and starts nothing', () => {
    const calls = stubRouteAndFetch('/', { activity_project: 'ACME-1', activity_from: '2026-07-01' })
    useActivityFirstPage()
    useActivityFirstPage({ join: true })

    const [page, card] = calls
    expect(page!.url).toBe('/api/v1/me/activity')
    expect(card!.url).toBe(page!.url)
    expect(card!.key).toBe(page!.key)
    expect(card!.query).toEqual(page!.query)
    expect(page!.query).toEqual({ project: 'ACME-1', from: '2026-07-01', limit: 25 })
    expect(page!.immediate).toBe(true)
    expect(card!.immediate).toBe(false)
  })

  it('Home and My usage use different entries, so one never shows the other\'s rows', () => {
    const home = stubRouteAndFetch('/')
    useActivityFirstPage()
    const usage = stubRouteAndFetch('/usage')
    useActivityFirstPage()

    expect(home[0]!.key).not.toBe(usage[0]!.key)
  })

  it('a filter in the address is its own entry', () => {
    const plain = stubRouteAndFetch('/')
    useActivityFirstPage()
    const filtered = stubRouteAndFetch('/', { activity_project: 'ACME-1' })
    useActivityFirstPage()

    expect(plain[0]!.key).not.toBe(filtered[0]!.key)
  })
})
