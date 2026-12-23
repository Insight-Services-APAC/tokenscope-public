import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { globSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import {
  AI_BUDGET_READ,
  CHROME_READS,
  EARLY_FETCH_TTL_MS,
  HOME_READS,
  USAGE_READS,
  USAGE_WINDOW_READS,
  LAYOUTLESS_PATHS,
  SHARED_TAKE_MS,
  dropEarlyFetches,
  earlyFetch,
  earlyKey,
  earlyReadsFor,
  holdUntilHydrated,
  resetEarlyFetches,
  routePath,
  startEarlyFetches,
} from '../../../app/utils/early-fetch'

const root = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(resolve(root, p), 'utf8')

describe('earlyKey', () => {
  it('is one key for the same URL and query, however the query is written', () => {
    expect(earlyKey('/api/v1/me/instances', { spend: 'none', limit: 500 })).toBe(
      earlyKey('/api/v1/me/instances?limit=500', { spend: 'none' }),
    )
    expect(earlyKey('/api/v1/me/inbox?limit=1&ack_state=unread')).toBe(earlyKey('/api/v1/me/inbox?ack_state=unread&limit=1'))
  })

  it('tells different queries apart', () => {
    expect(earlyKey('/api/v1/me/instances', { limit: 500 })).not.toBe(earlyKey('/api/v1/me/instances', { limit: 500, spend: 'none' }))
  })
})

describe('earlyReadsFor', () => {
  it('sends nothing for someone not signed in (the login page)', () => {
    expect(earlyReadsFor('/', false)).toEqual([])
    expect(earlyReadsFor('/login', false)).toEqual([])
  })

  it("sends the chrome on every page, and Home's own reads on Home only", () => {
    expect(earlyReadsFor('/projects', true)).toEqual(CHROME_READS)
    expect(earlyReadsFor('/', true)).toEqual([...CHROME_READS, ...HOME_READS])
  })

  it("sends My usage's reads on its default window, with the AI budget only where it is offered", () => {
    expect(earlyReadsFor('/usage', true)).toEqual([...CHROME_READS, ...USAGE_READS, ...USAGE_WINDOW_READS])
    expect(earlyReadsFor('/usage/', true, { search: '?lane=billed', features: ['ai-budget'] })).toEqual([
      ...CHROME_READS,
      ...USAGE_READS,
      ...USAGE_WINDOW_READS,
      AI_BUDGET_READ,
    ])
  })

  it('leaves the window reads to the page when the address names a month or a range', () => {
    for (const search of ['?month=2026-11', '?from=2026-11-01&to=2026-11-15', '?to=2026-11-15']) {
      expect(earlyReadsFor('/usage', true, { search, features: ['ai-budget'] })).toEqual([...CHROME_READS, ...USAGE_READS])
    }
  })

  it('sends nothing on a page without the layout', () => {
    expect(earlyReadsFor('/oauth/authorize', true)).toEqual([])
    expect(earlyReadsFor('/oauth/authorize/', true)).toEqual([])
    expect(earlyReadsFor('/mail/stop', true)).toEqual([])
  })

  it('knows every page that declares layout: false', () => {
    const pages = globSync('app/pages/**/*.vue', { cwd: root })
      .filter((p) => /layout:\s*false/.test(read(p)))
      .map((p) => '/' + relative('app/pages', p).replace(/\.vue$/, '').replace(/(^|\/)index$/, ''))
      .map((p) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p))
      .sort()
    expect(pages.filter((p) => p.includes('['))).toEqual([])
    expect(pages).toEqual([...LAYOUTLESS_PATHS].sort())
  })
})

describe('routePath', () => {
  it("takes an installer's base path off, as the router does", () => {
    expect(routePath('/', '/')).toBe('/')
    expect(routePath('/usage', '/')).toBe('/usage')
    expect(routePath('/ts/', '/ts/')).toBe('/')
    expect(routePath('/ts', '/ts/')).toBe('/')
    expect(routePath('/ts/usage', '/ts/')).toBe('/usage')
    expect(routePath('/tsx/usage', '/ts/')).toBe('/tsx/usage')
  })
})

describe('earlyFetch', () => {
  const fallback = vi.fn(async (url: string) => ({ from: 'fetch', url }))

  beforeEach(() => {
    resetEarlyFetches()
    fallback.mockClear()
    vi.stubGlobal('$fetch', fallback)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('hands the request in flight to the first call for it, then fetches afresh', async () => {
    const early = vi.fn(async () => ({ from: 'early' }))
    startEarlyFetches([{ url: '/api/v1/me/instances', query: { limit: 500, spend: 'none' } }], early)
    expect(early).toHaveBeenCalledWith('/api/v1/me/instances', { query: { limit: 500, spend: 'none' } })

    const first = await earlyFetch('/api/v1/me/instances', { query: { spend: 'none', limit: 500 } })
    expect(first).toEqual({ from: 'early' })
    expect(fallback).not.toHaveBeenCalled()

    await earlyFetch('/api/v1/me/instances', { query: { spend: 'none', limit: 500 } })
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('hands nothing on once the reads are dropped, so a change of person fetches afresh', async () => {
    startEarlyFetches([{ url: '/api/v1/me/default-project' }], async () => ({ from: 'early' }))
    dropEarlyFetches()
    expect(await earlyFetch('/api/v1/me/default-project')).toEqual({ from: 'fetch', url: '/api/v1/me/default-project' })
  })

  it('does not hand a request to a call with a different query', async () => {
    startEarlyFetches([{ url: '/api/v1/me/instances', query: { limit: 500, spend: 'none' } }], async () => ({ from: 'early' }))
    expect(await earlyFetch('/api/v1/me/instances', { query: { limit: 500 } })).toEqual({ from: 'fetch', url: '/api/v1/me/instances' })
  })

  it('drops a request nobody took in time', async () => {
    vi.useFakeTimers()
    startEarlyFetches([{ url: '/api/v1/meta/build' }], async () => ({ from: 'early' }))
    vi.advanceTimersByTime(EARLY_FETCH_TTL_MS + 1)
    expect(await earlyFetch('/api/v1/meta/build')).toEqual({ from: 'fetch', url: '/api/v1/meta/build' })
  })

  it("passes a failure to the call that takes it, and never fetch's own option", async () => {
    startEarlyFetches([{ url: '/api/v1/me/assignments' }], async () => {
      throw Object.assign(new Error('not found'), { statusCode: 404 })
    })
    await expect(earlyFetch('/api/v1/me/assignments')).rejects.toMatchObject({ statusCode: 404 })

    await earlyFetch('/api/v1/me/alert-counts', { $fetch: earlyFetch, signal: undefined })
    expect(fallback).toHaveBeenCalledWith('/api/v1/me/alert-counts', { signal: undefined })
  })

  it('holds an early answer, and an early failure, until hydration ends, so the first browser render matches the server', async () => {
    let endHydration!: () => void
    holdUntilHydrated(new Promise<void>((r) => { endHydration = r }))
    startEarlyFetches([{ url: '/api/v1/me/instances' }, { url: '/api/v1/me/assignments' }], async (url) => {
      if (url === '/api/v1/me/assignments') throw Object.assign(new Error('down'), { statusCode: 503 })
      return { from: 'early' }
    })
    const settled: string[] = []
    const ok = earlyFetch('/api/v1/me/instances').then(() => settled.push('answer'))
    const bad = earlyFetch('/api/v1/me/assignments').catch(() => settled.push('failure'))
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(settled).toEqual([])
    endHydration()
    await Promise.all([ok, bad])
    expect(settled.sort()).toEqual(['answer', 'failure'])
  })

  it('does not hold a read that was not started early', async () => {
    holdUntilHydrated(new Promise<void>(() => {}))
    expect(await earlyFetch('/api/v1/meta/build')).toEqual({ from: 'fetch', url: '/api/v1/meta/build' })
  })
})

describe('every early read matches the call that takes it', () => {
  const sites: Record<string, { file: string; query?: string; fetcher?: string }> = {
    '/api/v1/me/inbox?ack_state=unread&limit=1': { file: 'app/composables/useInboxUnread.ts' },
    '/api/v1/me/alert-counts': { file: 'app/composables/useAlertCounts.ts' },
    '/api/v1/meta/build': { file: 'app/components/ui/BuildStamp.vue' },
    '/api/v1/me/instances': { file: 'app/composables/useStoppedTools.ts', query: "query: { limit: 500, spend: 'none' }" },
    '/api/v1/me/assignments': { file: 'app/components/me/AssignmentNotice.vue', fetcher: 'app/composables/useMyAssignments.ts' },
    '/api/v1/me/default-project': { file: 'app/components/me/AssignmentNotice.vue', fetcher: 'app/composables/useMyAssignments.ts' },
    '/api/v1/me/reporting-lines': { file: 'app/pages/usage/index.vue', fetcher: 'app/components/reporting/ReportingLineCard.vue' },
    '/api/v1/me/ai-budget': { file: 'app/composables/useMyAiBudget.ts' },
  }
  const all = [...new Map([...CHROME_READS, ...HOME_READS, ...USAGE_READS, ...USAGE_WINDOW_READS, AI_BUDGET_READ].map((r) => [r.url, r])).values()]

  it('names a call site for every read', () => {
    expect(Object.keys(sites).sort()).toEqual(all.map((r) => r.url).sort())
  })

  for (const r of all) {
    it(`${r.url} is fetched as written, through earlyFetch`, () => {
      const site = sites[r.url]!
      const src = read(site.file)
      expect(src).toContain(r.url === '/api/v1/me/reporting-lines' ? `endpoint="${r.url}"` : `'${r.url}'`)
      if (site.query) expect(src).toContain(site.query)
      expect(read(site.fetcher ?? site.file)).toContain('$fetch: earlyFetchOption')
    })
  }

  it("My team asks for the manager axis first, the key My usage's early read is filed under", () => {
    expect(read('app/components/reporting/ReportingLineCard.vue')).toContain("const axis = ref<ReportingLineAxis>('manager')")
  })

  it('the plugin runs in the browser only and sends what earlyReadsFor says', () => {
    const plugin = read('app/plugins/early-fetch.client.ts')
    expect(plugin).toContain('routePath(window.location.pathname, useRuntimeConfig().app.baseURL)')
    expect(plugin).toContain('earlyReadsFor(path, signedIn, { search: window.location.search, features: caps?.features ?? [] })')
    expect(plugin).toContain("nuxtApp.payload.data['me-capabilities']")
    expect(read('app/composables/useMyAiBudget.ts')).toContain("key: 'me-capabilities'")
    expect(plugin).toContain('payload.serverRendered')
    expect(plugin).toContain('payload.error')
  })

  it('the plugin drops unused early reads when the person signed in changes in place', () => {
    expect(read('app/plugins/early-fetch.client.ts')).toContain('watch(() => session.value?.teammateId ?? null, () => dropEarlyFetches())')
  })

  it('a read two components share joins the request in flight', () => {
    expect(read('app/composables/useAlertCounts.ts')).toContain("dedupe: 'defer'")
  })
})

describe('the Microsoft 365 reads', () => {
  const urls = (path: string, search?: string) =>
    earlyReadsFor(path, true, { search, features: ['m365-copilot'] }).map((r) => r.url)

  it('start early on Home and My usage only where the organisation has it', () => {
    expect(urls('/').some((u) => u.includes('m365'))).toBe(false)
    expect(urls('/usage')).toEqual(expect.arrayContaining(['/api/v1/me/m365', '/api/v1/me/m365/balance']))
    for (const path of ['/', '/usage']) {
      expect(earlyReadsFor(path, true, { features: [] }).some((r) => r.url.includes('m365'))).toBe(false)
    }
  })

  it('gives one early answer to each of the two cards that ask for the same read, then asks afresh', async () => {
    resetEarlyFetches()
    const fetcher = vi.fn().mockResolvedValue({ n: 1 })
    const again = vi.fn().mockResolvedValue({ n: 2 })
    vi.stubGlobal('$fetch', again)
    startEarlyFetches(
      earlyReadsFor('/usage', true, { features: ['m365-copilot'] }).filter((r) => r.url === '/api/v1/me/m365'),
      fetcher,
    )
    await expect(earlyFetch('/api/v1/me/m365', { query: { month: undefined } })).resolves.toEqual({ n: 1 })
    await expect(earlyFetch('/api/v1/me/m365')).resolves.toEqual({ n: 1 })
    await expect(earlyFetch('/api/v1/me/m365')).resolves.toEqual({ n: 2 })
    expect(fetcher).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('does not hand the second answer to a caller that comes later', async () => {
    resetEarlyFetches()
    vi.useFakeTimers()
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ n: 2 }))
    startEarlyFetches([{ url: '/api/v1/me/m365', takers: 2 }], vi.fn().mockResolvedValue({ n: 1 }))
    await expect(earlyFetch('/api/v1/me/m365')).resolves.toEqual({ n: 1 })
    vi.advanceTimersByTime(SHARED_TAKE_MS + 1)
    await expect(earlyFetch('/api/v1/me/m365')).resolves.toEqual({ n: 2 })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
})
