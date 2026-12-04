// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import RegionPage from '../../../app/pages/admin/region.vue'
import SettingsPage from '../../../app/pages/admin/settings.vue'
import PoliciesIndexPage from '../../../app/pages/admin/policies/index.vue'
import ReportVisibilityPage from '../../../app/pages/admin/policies/report-visibility.vue'
import { entryForItem, matchAdminNavItem } from '../../../shared/nav/admin-nav'


const REGION_ID = '9a1e0000-0000-4000-8000-000000000001'

function stubNuxt(opts: { regionId?: string | null; signedIn?: boolean; query?: Record<string, string> } = {}) {
  const navigateTo = vi.fn(async () => undefined)
  vi.stubGlobal('definePageMeta', () => undefined)
  vi.stubGlobal('navigateTo', navigateTo)
  vi.stubGlobal('useRoute', () => ({ query: opts.query ?? {} }))
  vi.stubGlobal('useSession', () => ({
    session: ref(opts.signedIn === false ? null : { role: 'admin', regionId: opts.regionId === undefined ? REGION_ID : opts.regionId }),
  }))
  return navigateTo
}

async function open(page: unknown) {
  const Parent = defineComponent({ components: { Page: page as never }, template: '<Suspense><Page /></Suspense>' })
  const w = mount(Parent)
  await flushPromises()
  return w
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.location.hash = ''
})

describe('the old admin addresses that only redirect', () => {
  it('/admin/policies lands on Report access, and the sidebar selects that tab', async () => {
    const nav = stubNuxt()
    await open(PoliciesIndexPage)
    expect(nav).toHaveBeenCalledWith('/admin/policies/report-access', { redirectCode: 302, replace: true })
    expect(matchAdminNavItem('/admin/policies/report-access')?.to).toBe('/admin/policies/report-access')
    expect(entryForItem(matchAdminNavItem('/admin/policies/report-access'))).not.toBeNull()
  })

  it('/admin/policies/report-visibility lands on Report access', async () => {
    const nav = stubNuxt()
    await open(ReportVisibilityPage)
    expect(nav).toHaveBeenCalledWith('/admin/policies/report-access', { redirectCode: 302, replace: true })
  })

  it('/admin/region sends a region admin to their own region page, keeping the query, and others to the list', async () => {
    const own = stubNuxt({ query: { tab: 'people' } })
    await open(RegionPage)
    expect(own).toHaveBeenCalledWith(`/admin/regions/${REGION_ID}?tab=people`)
    vi.unstubAllGlobals()
    const none = stubNuxt({ regionId: null })
    await open(RegionPage)
    expect(none).toHaveBeenCalledWith('/admin/regions')
    expect(matchAdminNavItem('/admin/regions')?.to).toBe('/admin/regions')
    expect(matchAdminNavItem(`/admin/regions/${REGION_ID}`)?.to).toBe('/admin/regions')
  })

  it.each([
    ['#report-visibility', '/admin/policies/report-access'],
    ['#governance', '/admin/policies/detection-thresholds'],
    ['#lifecycle', '/admin/policies/project-lifecycle'],
    ['#directory', '/admin/policies/directory-exclusions'],
    ['', '/admin/system'],
    ['#something-unknown', '/admin/system'],
  ])('/admin/settings%s lands on %s, a tab the sidebar knows', async (hash, lands) => {
    const nav = stubNuxt()
    window.location.hash = hash
    await open(SettingsPage)
    expect(nav).toHaveBeenCalledWith(lands, { replace: true })
    expect(matchAdminNavItem(lands)?.to, `${lands} is not a tab`).toBe(lands)
  })
})
