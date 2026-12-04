// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, onBeforeMount, ref } from 'vue'
import { useM365 } from '../../../app/composables/useM365'
import HomeLine from '../../../app/components/m365/HomeLine.vue'
import MyUsageCard from '../../../app/components/m365/MyUsageCard.vue'
import PeopleSettingsCard from '../../../app/components/m365/PeopleSettingsCard.vue'

let features: string[] | undefined
let bodies: Record<string, unknown>
let started: string[]

beforeEach(() => {
  features = undefined
  bodies = {}
  started = []
  vi.stubGlobal('useLazyFetch', (url: string, opts?: { immediate?: boolean }) => {
    if (url === '/api/v1/me/capabilities') {
      const data = ref<unknown>(features ? { features } : null)
      return { data, error: ref(null), status: ref('success'), refresh: async () => { data.value = features ? { features } : null } }
    }
    const data = ref<unknown>(null)
    const status = ref('idle')
    const run = async () => {
      started.push(url)
      data.value = bodies[url] ?? null
      status.value = 'success'
    }
    if (opts?.immediate !== false) void run()
    return { data, error: ref(null), status, refresh: run }
  })
})
afterEach(() => vi.unstubAllGlobals())

const stubs = { global: { stubs: { UiCard: { template: '<div><slot /></div>' }, UiButton: true, ChartsViewSwitch: true, InfoDot: true, NuxtLink: true } } }
const m365Calls = () => started.filter((u) => u.includes('/m365'))

describe('no /m365 request while the preview is off', () => {
  for (const [label, caps] of [['no capabilities yet', undefined], ['the switch off', ['ai-budget']]] as const) {
    it(`HomeLine and the My usage card start no read: ${label}`, async () => {
      features = caps as string[] | undefined
      const a = mount(HomeLine)
      const b = mount(MyUsageCard, { ...stubs, props: {} })
      await flushPromises()
      expect(m365Calls()).toEqual([])
      expect(a.element.nodeType).toBe(Node.COMMENT_NODE)
      expect(b.find('[data-testid^="m365-"]').exists()).toBe(false)
    })
  }

  it('a changed window while off still makes no request', async () => {
    features = ['ai-budget']
    const w = mount(MyUsageCard, { ...stubs, props: { month: '2026-10' } })
    await w.setProps({ month: '2026-11' })
    await flushPromises()
    expect(m365Calls()).toEqual([])
  })

  it('they read once the switch is on', async () => {
    features = ['m365-copilot']
    bodies['/api/v1/m365/summary'] = { connected: true, serviceCredits: 10, missingDays: 0 }
    mount(HomeLine)
    mount(MyUsageCard, { ...stubs, props: {} })
    await flushPromises()
    expect(m365Calls()).toEqual(expect.arrayContaining(['/api/v1/m365/summary', '/api/v1/me/m365', '/api/v1/me/m365/balance']))
  })
})

describe('useM365 timing and refresh (issue 743)', () => {
  it('starts no read before mount, even with the capabilities on', async () => {
    features = ['m365-copilot']
    let beforeMount = -1
    const C = defineComponent({
      setup() {
        const r = useM365('/api/v1/m365/summary')
        onBeforeMount(() => { beforeMount = m365Calls().length })
        return () => String(r.ready.value)
      },
    })
    mount(C)
    expect(beforeMount).toBe(0)
    await flushPromises()
    expect(m365Calls()).toEqual(['/api/v1/m365/summary'])
  })

  it('refresh asks the capabilities again: switched off meanwhile, no /m365 call', async () => {
    features = ['m365-copilot']
    let api!: ReturnType<typeof useM365>
    mount(defineComponent({ setup() { api = useM365('/api/v1/m365/summary'); return () => '' } }))
    await flushPromises()
    started.length = 0
    features = ['ai-budget']
    await api.refresh()
    await flushPromises()
    expect(m365Calls()).toEqual([])
    expect(api.absent.value).toBe(true)
  })

  it('a window change asks the capabilities again: switched off meanwhile, no /m365 call', async () => {
    features = ['m365-copilot']
    const month = ref('2026-10')
    mount(defineComponent({ setup() { useM365('/api/v1/me/m365', () => ({ month: month.value })); return () => '' } }))
    await flushPromises()
    started.length = 0
    features = ['ai-budget']
    month.value = '2026-11'
    await flushPromises()
    expect(m365Calls()).toEqual([])
  })

  it('a window change follows a preview switched on meanwhile, reading once', async () => {
    features = ['ai-budget']
    const month = ref('2026-10')
    let api!: ReturnType<typeof useM365>
    mount(defineComponent({ setup() { api = useM365('/api/v1/me/m365', () => ({ month: month.value })); return () => '' } }))
    await flushPromises()
    expect(m365Calls()).toEqual([])
    features = ['m365-copilot']
    month.value = '2026-11'
    await flushPromises()
    expect(m365Calls()).toEqual(['/api/v1/me/m365'])
    expect(api.absent.value).toBe(false)
  })

  it('refresh reads once when the preview was switched on meanwhile', async () => {
    features = ['ai-budget']
    let api!: ReturnType<typeof useM365>
    mount(defineComponent({ setup() { api = useM365('/api/v1/m365/summary'); return () => '' } }))
    await flushPromises()
    features = ['m365-copilot']
    await api.refresh()
    await flushPromises()
    expect(m365Calls()).toEqual(['/api/v1/m365/summary'])
  })
})

describe('the per-person settings card waits for a tenant (issue 743)', () => {
  const SETTINGS = { settings: { fetchDial: 1, askDial: 1, ingestCap: 1000 }, defaults: { fetchDial: 1, askDial: 1, ingestCap: 1000 } }
  const TENANT = '/api/v1/m365/tenant'

  it('is hidden with no tenant, shown once the tenant card would say Connected', async () => {
    features = ['m365-copilot']
    bodies['/api/v1/m365/people-settings'] = SETTINGS
    bodies[TENANT] = { tenant: null, reads: [], signInTenantId: null, itRequest: '', today: '2026-11-20' }
    const off = mount(PeopleSettingsCard)
    await flushPromises()
    expect(off.find('[data-testid="m365-people-settings-card"]').exists()).toBe(false)

    bodies[TENANT] = { tenant: { tenantId: 't', displayName: null, connectedAt: '2026-11-01T00:00:00Z', backfill: null }, reads: [], signInTenantId: null, itRequest: '', today: '2026-11-20' }
    const on = mount(PeopleSettingsCard)
    await flushPromises()
    expect(on.find('[data-testid="m365-people-settings-card"]').exists()).toBe(true)
  })
})
