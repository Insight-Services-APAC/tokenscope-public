import { computed, reactive, ref } from 'vue'
import { stubUseFetchViaFetch } from './use-fetch-via-fetch'
import { vi } from 'vitest'

export interface ActivityCardEnv {
  route: { query: Record<string, string> }
  query: Record<string, string>
  replace: ReturnType<typeof vi.fn>
  projects: { id: string; code: string; display_name: string }[]
  m365Urls: string[]
}

export function stubActivityCardEnv(
  opts: {
    query?: Record<string, string>
    projects?: { id: string; code: string; display_name: string }[]
    projectsError?: unknown
    today?: string | null
    features?: string[]
    m365Coverage?: 'per-person' | 'company' | 'none'
  } = {},
): ActivityCardEnv {
  const route = reactive({ query: { ...(opts.query ?? {}) } as Record<string, string> })
  const replace = vi.fn((to: { query: Record<string, string> }) => {
    route.query = { ...to.query }
    return Promise.resolve()
  })
  const projects = opts.projects ?? [
    { id: 'p1', code: 'ACME-1', display_name: 'Acme' },
    { id: 'p2', code: 'FALCON', display_name: 'Project Falcon' },
  ]
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({ replace }))
  stubUseFetchViaFetch()
  const m365Urls: string[] = []
  vi.stubGlobal('useLazyFetch', (url?: string) => {
    if (url?.includes('/m365')) m365Urls.push(url)
    return {
      data: ref(
        url === '/api/v1/me/capabilities'
          ? { features: opts.features ?? [] }
          : url === '/api/v1/me/m365'
            ? { coverage: opts.m365Coverage ?? 'per-person' }
            : { projects },
      ),
      error: ref(opts.projectsError ?? null),
      pending: ref(false),
      status: ref('success'),
      refresh: vi.fn(),
    }
  })
  const today = opts.today === undefined ? '2026-11-11' : opts.today
  vi.stubGlobal('useServerClock', () => ({
    clock: computed(() => null),
    today: computed(() => today),
    settledThrough: computed(() => today),
  }))
  return { route, query: route.query, replace, projects, m365Urls }
}
