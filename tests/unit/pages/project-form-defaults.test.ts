// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createSSRApp, defineComponent, h, nextTick, ref, Suspense, type Ref } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import { resolveServerClock } from '../../../shared/reports/clock'
import NewProjectPage from '../../../app/pages/projects/new.vue'
import RequestPage from '../../../app/pages/projects/request.vue'

const REGION = '9a1e0000-0000-4000-8000-0000000000a1'
const MY_UNIT = '9a1e0000-0000-4000-8000-0000000000b1'
const OTHER_UNIT = '9a1e0000-0000-4000-8000-0000000000b2'
const unitsPayload = {
  units: [
    { id: MY_UNIT, display_name: 'Mine', path: 'a.mine', region_id: REGION, region_code: 'a', region_name: 'A' },
    { id: OTHER_UNIT, display_name: 'Other', path: 'a.other', region_id: REGION, region_code: 'a', region_name: 'A' },
  ],
  my_unit_id: MY_UNIT,
}

const PASS = { template: '<div><slot /><slot name="actions" /></div>' }
const STUBS = {
  UiPageHead: PASS,
  UiBreadcrumb: true,
  UiCard: PASS,
  UiButton: { template: '<button><slot /></button>' },
  UiEmptyState: PASS,
  NuxtLink: { template: '<a><slot /></a>' },
}

function stubNuxt(role: string, units: Ref<unknown>, onFetch: () => void = () => {}) {
  vi.stubGlobal('useSession', () => ({
    session: ref({ teammateId: 't1', email: 't1@x.test', displayName: 'T One', role, regionId: REGION }),
    ensure: async () => {},
  }))
  vi.stubGlobal('useFetch', (url: string) => {
    onFetch()
    if (url === '/api/v1/pickers/business-units') return { data: units, error: ref(null), pending: ref(false) }
    if (url === '/api/v1/me/capabilities') {
      return { data: ref({ can_create_projects: false, pm_own_region_only: false, region_id: REGION }) }
    }
    return { data: ref(null), error: ref(null), pending: ref(false) }
  })
  vi.stubGlobal('useProjectCreate', () => ({ submitting: ref(false), error: ref(null), submit: vi.fn() }))
  vi.stubGlobal('navigateTo', vi.fn())
  vi.stubGlobal('$fetch', vi.fn())
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('/projects/new — the server renders what the client hydrates', () => {
  it('a region admin: picker data landing after setup still selects the region, so the PM label is the admin one', async () => {
    const units = ref<unknown>({ units: [], my_unit_id: null })
    const clock = stubServerClock(null)
    let landed = false
    stubNuxt('admin', units, () => {
      if (landed) return
      landed = true
      queueMicrotask(() => {
        units.value = unitsPayload
        clock.value.value = resolveServerClock(new Date('2026-08-15T12:00:00Z'))
      })
    })
    const app = createSSRApp({ render: () => h(Suspense, null, { default: () => h(NewProjectPage) }) })
    for (const [name, c] of Object.entries(STUBS)) {
      app.component(name, c === true ? { render: () => null } : c)
    }
    const html = await renderToString(app)
    expect(html).toContain('Project manager (optional)')
    expect(html).toContain('value="2026-08-01"')
  })
})

describe('/projects/request — the requester’s own Business Unit', () => {
  async function mountRequest(units: Ref<unknown>) {
    stubNuxt('developer', units)
    stubServerClock('2026-08-15T12:00:00Z')
    const Parent = defineComponent({
      components: { RequestPage },
      template: '<Suspense><RequestPage /></Suspense>',
    })
    const w = mount(Parent, { global: { stubs: STUBS } })
    await flushPromises()
    return w
  }
  const couSelect = (w: ReturnType<typeof mount>) => w.find('select[data-testid="project-request-cou"]').element as HTMLSelectElement

  it('is selected when the units arrive after the session region', async () => {
    const units = ref<unknown>({ units: [], my_unit_id: null })
    const w = await mountRequest(units)
    units.value = unitsPayload
    await nextTick()
    expect(couSelect(w).value).toBe(MY_UNIT)
  })

  it('never overwrites the person’s own choice when the units refresh', async () => {
    const units = ref<unknown>(unitsPayload)
    const w = await mountRequest(units)
    expect(couSelect(w).value).toBe(MY_UNIT)
    await w.find('select[data-testid="project-request-cou"]').setValue(OTHER_UNIT)
    units.value = { ...unitsPayload }
    await nextTick()
    expect(couSelect(w).value).toBe(OTHER_UNIT)
  })
})

describe('the suggested budget on both forms', () => {
  const HINT = { suggestion: { count: 4, median_usd: '1250.00', min_usd: '800.00', max_usd: '2100.00' } }

  async function mountForm(page: typeof NewProjectPage, role: string) {
    stubNuxt(role, ref<unknown>(unitsPayload))
    stubServerClock('2026-08-15T12:00:00Z')
    vi.stubGlobal('$fetch', vi.fn(async (url: string) => (url.includes('suggested-budget') ? HINT : { projects: [] })))
    const Parent = defineComponent({ components: { Page: page }, template: '<Suspense><Page /></Suspense>' })
    const w = mount(Parent, { global: { stubs: STUBS } })
    await flushPromises()
    return w
  }

  it.each([
    ['new project', NewProjectPage, 'new-project'],
    ['request', RequestPage, 'project-request'],
  ] as const)('%s: not pre-filled, and Use this fills the field', async (_n, page, prefix) => {
    const w = await mountForm(page as typeof NewProjectPage, 'admin')
    const budget = () => w.get(`input[data-testid="${prefix}-budget"]`).element as HTMLInputElement
    expect(w.get(`[data-testid="${prefix}-budget-suggestion"]`).text()).toContain('about $1,250 a month')
    expect(budget().value).toBe('')
    await w.get(`[data-testid="${prefix}-budget-suggestion-use"]`).trigger('click')
    expect(budget().value).toBe('1250.00')
  })

  it('is hidden when the server finds fewer than three ended projects', async () => {
    stubNuxt('admin', ref<unknown>(unitsPayload))
    stubServerClock('2026-08-15T12:00:00Z')
    vi.stubGlobal('$fetch', vi.fn(async () => ({ suggestion: null, projects: [] })))
    const Parent = defineComponent({ components: { Page: RequestPage }, template: '<Suspense><Page /></Suspense>' })
    const w = mount(Parent, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.find('[data-testid="project-request-budget-suggestion"]').exists()).toBe(false)
  })
})
