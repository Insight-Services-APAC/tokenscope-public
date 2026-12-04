// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createSSRApp, h, nextTick, ref, type Component } from 'vue'
import { renderToString } from 'vue/server-renderer'
import AdminOverview from '../../../app/pages/admin/index.vue'
import ReportingLineCard from '../../../app/components/reporting/ReportingLineCard.vue'

vi.mock('../../../app/composables/useAdminAccess', async () => {
  const { computed } = await import('vue')
  return {
    useAdminAccess: () => ({
      isAdmin: computed(() => true),
      isPlatform: computed(() => false),
      displayName: computed(() => 'Bea'),
      roleDisplay: computed(() => 'Admin'),
    }),
  }
})
vi.mock('../../../app/composables/useAlertCounts', () => ({ refreshAlertCounts: async () => {} }))
vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC'), isLocal: ref(false) }) }
})

async function serverIdleThenBrowserPending(root: Component): Promise<{ html: string; hydration: string[] }> {
  let serverSide = true
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useLazyFetch', () => ({
    data: ref(null),
    error: ref(null),
    status: ref(serverSide ? 'idle' : 'pending'),
    refresh: async () => {},
  }))
  const hydration: string[] = []
  const make = () => {
    const app = createSSRApp({ render: () => h(root) })
    app.config.warnHandler = (msg, _i, trace) => {
      if (msg.includes('Hydration')) hydration.push(`${msg}${trace}`)
    }
    return app
  }
  const html = await renderToString(make())
  serverSide = false
  const el = document.createElement('div')
  el.innerHTML = html
  document.body.appendChild(el)
  const spy = vi.spyOn(console, 'error').mockImplementation((...a) => {
    const line = a.join(' ')
    if (line.includes('Hydration')) hydration.push(line)
  })
  try {
    make().mount(el)
    await nextTick()
  } finally {
    spy.mockRestore()
  }
  return { html, hydration }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('a page whose read is browser-only hydrates cleanly while that read is still out', () => {
  it('admin Overview: the server and the browser both draw the loading line', async () => {
    const { html, hydration } = await serverIdleThenBrowserPending(AdminOverview)
    expect(hydration).toEqual([])
    expect(html).toContain('admin-overview-busy')
  })

  it('My team on My usage: the server and the browser both draw the loading line', async () => {
    const card = { render: () => h(ReportingLineCard, { endpoint: '/api/v1/me/reporting-lines', params: {}, wrapped: true, title: 'My team', testid: 'me-reporting-line', usageOnly: false }) }
    const { html, hydration } = await serverIdleThenBrowserPending(card)
    expect(hydration).toEqual([])
    expect(html).toContain('me-reporting-line-loading')
  })
})
