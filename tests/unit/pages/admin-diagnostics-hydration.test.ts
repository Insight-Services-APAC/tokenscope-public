// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createSSRApp, h, nextTick, ref } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { flushPromises } from '@vue/test-utils'
import Page from '../../../app/pages/admin/diagnostics.vue'
import UiCard from '../../../app/components/ui/Card.vue'
import UiEyebrow from '../../../app/components/ui/Eyebrow.vue'
import UiBadge from '../../../app/components/ui/Badge.vue'
import UiButton from '../../../app/components/ui/Button.vue'
import UiPageHead from '../../../app/components/ui/PageHead.vue'
import UiFetchErrorBanner from '../../../app/components/ui/FetchErrorBanner.vue'
import AdminPageSkeleton from '../../../app/components/admin/AdminPageSkeleton.vue'
import AdminHealthFold from '../../../app/components/admin/HealthFold.vue'
import AlertsAlertList from '../../../app/components/alerts/AlertList.vue'
import AdminMailStatusLine from '../../../app/components/admin/MailStatusLine.vue'
import AdminArrivalsTodayLine from '../../../app/components/admin/ArrivalsTodayLine.vue'
import AdminRequestTimes from '../../../app/components/admin/RequestTimes.vue'

vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC'), isLocal: ref(false) }) }
})
vi.mock('../../../app/composables/useAlertCounts', () => ({ refreshAlertCounts: async () => {} }))

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

// why(invariant): Nuxt starts an immediate client-only read before the hydrating render, so it is pending in the browser while the server drew idle; a read that is not immediate stays idle in both
const SNAPSHOT = {
  postgres: { reachable: true, latencyMs: 3, activeMigration: null },
  redis: { unavailable: true, reason: 'not wired' },
  queues: { unavailable: true, reason: 'not wired' },
  pipeline: { lastUsageSeen: null, lastLedgerWrite: null, usageAgeMinutes: null, ledgerAgeMinutes: null, status: 'unknown' },
  workers: [],
  dispatchBudgetMs: 1000,
  lastSync: [],
  directoryRead: null,
  nodeEnv: 'test',
  containerInfo: { revision: null },
}

async function serverThenBrowser(features: string[], role = 'platform-admin') {
  let serverSide = true
  const snapshot = ref<unknown>(null)
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
  vi.stubGlobal('useLazyFetch', (url: string, o: { immediate?: boolean } = {}) => {
    const idle = serverSide || o.immediate === false
    return {
      data: url === '/api/v1/me/capabilities' ? ref({ features }) : url === '/api/v1/admin/diagnostics' ? snapshot : ref(null),
      error: ref(null),
      status: ref(idle ? 'idle' : 'pending'),
      pending: ref(!idle),
      refresh: async () => {},
    }
  })
  const problems: string[] = []
  const make = () => {
    const app = createSSRApp({ render: () => h(Page) })
    const parts = { UiCard, UiEyebrow, UiBadge, UiButton, UiPageHead, UiFetchErrorBanner, AdminPageSkeleton, AdminHealthFold, AlertsAlertList, AdminMailStatusLine, AdminArrivalsTodayLine, AdminRequestTimes }
    for (const [name, c] of Object.entries(parts)) app.component(name, c as never)
    app.component('NuxtLink', { template: '<a><slot /></a>' })
    app.component('AlertsSendToPerson', { template: '<span />' })
    app.config.warnHandler = (msg, _i, trace) => {
      problems.push(`${msg}${trace}`)
    }
    return app
  }
  const html = await renderToString(make())
  serverSide = false
  const el = document.createElement('div')
  el.innerHTML = html
  document.body.appendChild(el)
  const spy = vi.spyOn(console, 'error').mockImplementation((...a) => {
    problems.push(a.join(' '))
  })
  try {
    make().mount(el)
    await nextTick()
    snapshot.value = SNAPSHOT
    await flushPromises()
  } finally {
    spy.mockRestore()
  }
  return { html, problems, dom: el }
}

describe('Admin Diagnostics first paint', () => {
  it('hydrates with no mismatch while its reads are out', async () => {
    const { html, problems } = await serverThenBrowser(['m365-copilot'])
    expect(problems).toEqual([])
    expect(html).toContain('data-testid="admin-diagnostics"')
  })

  it('draws no Microsoft 365 line, and so no heading, when the install does not offer it', async () => {
    const { problems, dom } = await serverThenBrowser([])
    expect(problems).toEqual([])
    expect(dom.querySelector('[data-testid="admin-health-m365"]')).toBeNull()
    expect(dom.textContent).not.toContain('Microsoft 365')
  })

  it('draws the Microsoft 365 line for a platform admin once the preview is offered', async () => {
    const { problems, dom } = await serverThenBrowser(['m365-copilot'])
    expect(problems).toEqual([])
    expect(dom.querySelector('[data-testid="admin-health-m365"]')).not.toBeNull()
  })

  it('never draws it for an admin who is not a platform admin', async () => {
    const { dom } = await serverThenBrowser(['m365-copilot'], 'admin')
    expect(dom.querySelector('[data-testid="admin-health-m365"]')).toBeNull()
  })
})
