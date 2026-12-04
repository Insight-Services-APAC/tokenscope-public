// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref, watch, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ActivityTagsPage from '../../app/pages/admin/activity-tags.vue'

const REGION_A = '9a1e0000-0000-4000-8000-0000000000a1'
const REGION_B = '9a1e0000-0000-4000-8000-0000000000a2'

const REGIONS = {
  regions: [
    { id: REGION_A, code: 'region-a', display_name: 'Region A' },
    { id: REGION_B, code: 'region-b', display_name: 'Region B' },
  ],
}

const STUBS = {
  UiPageHead: { props: ['title', 'sub', 'eyebrow'], template: '<div><slot name="actions" /></div>' },
  UiKpi: { template: '<div />' },
  UiBadge: { template: '<span><slot /></span>' },
  UiButton: { template: '<button type="submit"><slot /></button>' },
  UiCard: { template: '<div><slot /></div>' },
  UiEmptyState: { template: '<div />' },
  UiFetchErrorBanner: { template: '<div />' },
  UiAuxFetchError: { template: '<span />' },
  AdminHelpLink: { template: '<span />' },
  AdminResultToast: { template: '<div />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

type Guidance = { region_id: string; body: string } | null

function stubNuxt(guidance: Ref<Guidance>, put: (body: { region_id: string; body: string }) => Promise<{ body: string }>) {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin', regionId: REGION_A }) }))
  vi.stubGlobal('useLazyFetch', (url: unknown) => {
    const u = typeof url === 'function' ? (url as () => string)() : String(url)
    if (u.includes('/guidance')) return { data: guidance, error: ref(null), refresh: vi.fn(async () => {}) }
    if (u.includes('/regions')) return { data: ref(structuredClone(REGIONS)), error: ref(null), refresh: vi.fn(async () => {}) }
    return { data: ref({ region_id: REGION_A, activity_types: [] }), error: ref(null), refresh: vi.fn(async () => {}) }
  })
  vi.stubGlobal('useAdminBreadcrumbTail', () => ({ setTail: vi.fn() }))
  vi.stubGlobal('apiErrorDetail', (_e: unknown, fallback: string) => fallback)
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('$fetch', vi.fn(async (_url: string, opts: { body: { region_id: string; body: string } }) => put(opts.body)))
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('tagging guidance is bound to the region it was loaded for', () => {
  it('cannot save while the new region is still loading, and discards the old text', async () => {
    const guidance = ref<Guidance>({ region_id: REGION_A, body: 'Region A text.' })
    const put = vi.fn(async (b: { region_id: string; body: string }) => ({ body: b.body }))
    stubNuxt(guidance, put)
    const w = mount(ActivityTagsPage, { global: { stubs: STUBS } })
    await flushPromises()
    const text = w.get('[data-testid="tagging-guidance-text"]')
    expect((text.element as HTMLTextAreaElement).value).toBe('Region A text.')

    await w.get('[data-testid="admin-activity-tags-region-view"]').setValue(REGION_B)
    await flushPromises()
    expect((text.element as HTMLTextAreaElement).value).toBe('')
    expect(text.attributes('disabled')).toBeDefined()
    await w.get('[data-testid="tagging-guidance-save"]').trigger('click')
    await w.get('[data-testid="tagging-guidance"] form').trigger('submit')
    await flushPromises()
    expect(put).not.toHaveBeenCalled()

    guidance.value = { region_id: REGION_B, body: 'Region B text.' }
    await flushPromises()
    expect((text.element as HTMLTextAreaElement).value).toBe('Region B text.')
    expect(text.attributes('disabled')).toBeUndefined()
    w.unmount()
  })

  it('ignores a stale response for the region it just left and never writes region A text into B', async () => {
    const guidance = ref<Guidance>({ region_id: REGION_A, body: 'Region A text.' })
    let release: (v: { body: string }) => void = () => {}
    const put = vi.fn(() => new Promise<{ body: string }>((resolve) => { release = resolve }))
    stubNuxt(guidance, put)
    const w = mount(ActivityTagsPage, { global: { stubs: STUBS } })
    await flushPromises()
    const text = w.get('[data-testid="tagging-guidance-text"]')
    await text.setValue('Region A edited.')
    await w.get('[data-testid="tagging-guidance"] form').trigger('submit')
    await flushPromises()
    expect(put).toHaveBeenCalledWith({ region_id: REGION_A, body: 'Region A edited.' })

    await w.get('[data-testid="admin-activity-tags-region-view"]').setValue(REGION_B)
    guidance.value = { region_id: REGION_B, body: 'Region B text.' }
    await flushPromises()
    release({ body: 'Region A edited.' })
    await flushPromises()
    expect((text.element as HTMLTextAreaElement).value).toBe('Region B text.')
    expect(w.get('[data-testid="tagging-guidance-status"]').text()).toBe('')
    w.unmount()
  })
})
