import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { NuxtApp } from '#app'
import { SHARED_READ, reuseWithinRender } from '../../../app/utils/render-reuse'

const root = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(resolve(root, p), 'utf8')

function app(over: { server?: boolean; hydrating?: boolean; payload?: Record<string, unknown>; stat?: Record<string, unknown> }): NuxtApp {
  return {
    ssrContext: over.server ? {} : undefined,
    isHydrating: over.hydrating ?? false,
    payload: { data: over.payload ?? {} },
    static: { data: over.stat ?? {} },
  } as unknown as NuxtApp
}

describe('reuseWithinRender', () => {
  it('on the server, a second component asking for a key gets the answer the render already has', () => {
    expect(reuseWithinRender('server-clock', app({ server: true, payload: { 'server-clock': { today: '2026-12-05' } } }), { cause: 'initial' })).toEqual({ today: '2026-12-05' })
  })

  it('on the server, the first component to ask still fetches', () => {
    expect(reuseWithinRender('server-clock', app({ server: true }), { cause: 'initial' })).toBeUndefined()
  })

  it("while hydrating, the browser takes the server's answer, as Nuxt's default does", () => {
    expect(reuseWithinRender('me-projects', app({ hydrating: true, payload: { 'me-projects': { projects: [] } } }), { cause: 'initial' })).toEqual({ projects: [] })
  })

  it('after hydrating, a page the browser navigates to fetches afresh rather than reuse the first render', () => {
    expect(reuseWithinRender('me-projects', app({ payload: { 'me-projects': { projects: [] } } }), { cause: 'initial' })).toBeUndefined()
  })

  it('a manual refresh in the browser always fetches', () => {
    expect(reuseWithinRender('me-projects', app({ stat: { 'me-projects': { projects: [] } } }), { cause: 'refresh:manual' })).toBeUndefined()
  })

  it('a second asker joins a read still in flight instead of cancelling it', () => {
    expect(SHARED_READ.dedupe).toBe('defer')
  })
})

describe('every key Home and My usage share is read through SHARED_READ', () => {
  const shared: Record<string, string> = {
    "'server-clock'": 'app/composables/useServerClock.ts',
    "'me-projects'": 'app/composables/useMyProjects.ts',
    'computed(() => `me-home-recent:': 'app/composables/useRecentSpend.ts',
  }
  for (const [key, file] of Object.entries(shared)) {
    it(`${key} in ${file}`, () => {
      const src = read(file)
      expect(src).toContain(`key: ${key}`)
      expect(src).toContain('...SHARED_READ')
    })
  }

  it("the capabilities key is shared wherever Home's and My usage's components ask for it", () => {
    for (const f of ['app/composables/useMyAiBudget.ts', 'app/composables/useM365.ts']) {
      expect(read(f)).toMatch(/key: 'me-capabilities',\n\s+default: \(\) => null,\n\s+\.\.\.SHARED_READ/)
    }
  })

  it('the activity card and the tagging parts read my projects through the one shared key', () => {
    for (const f of ['app/components/me/ActivityCard.vue', 'app/components/usage/TagDialog.vue', 'app/components/usage/AllowanceAsk.vue']) {
      const src = read(f)
      expect(src).toContain('useMyProjects()')
      expect(src).not.toContain("'/api/v1/me/projects'")
    }
  })

  it('Home starts the recent-spend read in its own first wave, before it waits for its main read', () => {
    const home = read('app/pages/index.vue')
    const warm = home.indexOf('void useRecentSpend(ref(RECENT_SPEND_DEFAULT_WINDOW))')
    expect(warm).toBeGreaterThan(-1)
    expect(warm).toBeLessThan(home.indexOf('await homeFetch'))
  })

  it('suggestions stay off the server render, so they never hold back the first byte', () => {
    expect(read('app/composables/useProjectSuggestions.ts')).toContain('server: false')
  })})
