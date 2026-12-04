// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { reactive } from 'vue'
import { useReportState } from '../../../app/composables/useReportState'

const route = reactive<{ query: Record<string, string> }>({ query: {} })
const router = {
  replace: ({ query }: { query: Record<string, string> }) => {
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) next[k] = v as string
    route.query = next
  },
}

beforeEach(() => {
  route.query = {}
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => router)
})
afterEach(() => vi.unstubAllGlobals())

describe('useReportState — scope-tab URL sync (the shell tabModel)', () => {
  it('writing `scope` shallow-routes `?scope=` into the URL', () => {
    const rs = useReportState({ scope: 'region' })
    expect(rs.scope.value).toBe('region')
    rs.scope.value = 'finance'
    expect(route.query.scope).toBe('finance')
    expect(rs.scope.value).toBe('finance')
  })

  it('switching scope via patch DROPS the previous scope\'s ou/cc drill', () => {
    route.query = { scope: 'region', region: 'r1', ou: 'o1', cc: 'c1' }
    const rs = useReportState()
    rs.patch({ scope: 'finance', ou: null, cc: null })
    expect(route.query.scope).toBe('finance')
    expect(route.query.ou).toBeUndefined()
    expect(route.query.cc).toBeUndefined()
    expect(route.query.region).toBe('r1')
  })

  it('month/region writes round-trip through the URL', () => {
    const rs = useReportState({ scope: 'region' })
    rs.month.value = '2026-05'
    rs.region.value = 'r2'
    expect(route.query.month).toBe('2026-05')
    expect(route.query.region).toBe('r2')
    rs.region.value = null
    expect(route.query.region).toBeUndefined()
  })

  it('an invalid `?scope=` falls back to the provided default (client gating is UX only)', () => {
    route.query = { scope: 'bogus' }
    const rs = useReportState({ scope: 'region' })
    expect(rs.scope.value).toBe('region')
  })
})
