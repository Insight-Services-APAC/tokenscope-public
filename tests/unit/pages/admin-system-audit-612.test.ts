// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import SystemPage from '../../../app/pages/admin/system.vue'
import { stubServerClock } from '../../helpers/server-clock'


interface LazyEntry {
  data: Ref<unknown>
  error: Ref<unknown>
  refresh: ReturnType<typeof vi.fn>
  url: () => string
}
const lazy = new Map<string, LazyEntry>()

const STUBS = {
  UiPageHead: { props: ['title', 'sub', 'eyebrow'], template: '<h1>{{ title }}</h1>' },
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<span><slot /></span>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiFetchErrorBanner: { props: ['error', 'label'], template: '<div v-if="error" />' },
  AdminPageSkeleton: { template: '<div />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

function stubGlobals() {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin', regionId: '', displayName: 'Ada' }) }))
  vi.stubGlobal('useFetch', () => ({ data: ref<unknown>(null), error: ref(null), refresh: async () => {} }))
  vi.stubGlobal('useLazyFetch', (url: string | (() => string), opts: { key?: string }) => {
    const key = opts.key ?? String(url)
    const entry: LazyEntry = {
      data: ref<unknown>(null),
      error: ref<unknown>(null),
      url: typeof url === 'function' ? url : () => url,
      refresh: vi.fn(async () => {
        if (key === 'system-audit-24h') entry.data.value = { total: 1234 }
      }),
    }
    lazy.set(key, entry)
    return entry
  })
}

const audit = () => lazy.get('system-audit-24h')!
const auditFact = (w: ReturnType<typeof mount>) => w.get('[data-testid="system-fact-audit"]')

beforeEach(() => {
  lazy.clear()
  stubGlobals()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('System audit-volume fact (#612, moved from the Overview)', () => {
  it('issues the audit read when the clock is already present at setup', async () => {
    stubServerClock('2026-11-11T10:00:00Z')
    const w = mount(SystemPage, { global: { stubs: STUBS } })
    await flushPromises()
    expect(audit().refresh).toHaveBeenCalledTimes(1)
    expect(audit().url()).toBe(`/api/v1/admin/audit?limit=1&since=${encodeURIComponent('2026-11-10T10:00:00.000Z')}`)
    expect(auditFact(w).text()).toContain('1,234')
  })

  it('issues it once the clock lands after mount, and reads busy until then', async () => {
    const clock = stubServerClock(null)
    const w = mount(SystemPage, { global: { stubs: STUBS } })
    await flushPromises()
    expect(audit().refresh).not.toHaveBeenCalled()
    expect(auditFact(w).text()).toContain('…')
    clock.value.value = stubServerClock('2026-11-11T10:00:00Z').value.value
    await flushPromises()
    expect(audit().refresh).toHaveBeenCalledTimes(1)
    expect(auditFact(w).text()).toContain('1,234')
  })

  it('a failed clock read says unknown, and Retry re-reads the clock', async () => {
    const clock = stubServerClock(null)
    clock.error.value = new Error('clock read failed')
    const w = mount(SystemPage, { global: { stubs: STUBS } })
    await flushPromises()
    expect(auditFact(w).text()).toContain('unknown')
    await w.get('[data-testid="system-facts-retry"]').trigger('click')
    expect(clock.refresh).toHaveBeenCalledTimes(1)
    expect(audit().refresh).not.toHaveBeenCalled()
  })
})
