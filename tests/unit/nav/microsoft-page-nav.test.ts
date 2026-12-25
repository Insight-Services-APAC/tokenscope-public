// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import AppHeader from '../../../app/components/nav/AppHeader.vue'
import FinopsLayout from '../../../app/layouts/finops.vue'
import { isNavLinkActive, navPathFor } from '../../../shared/nav/active-link'

const NuxtLink = { props: ['to'], template: '<a :href="to"><slot /></a>' }

afterEach(() => vi.unstubAllGlobals())

describe('the menu item that is on, on the Microsoft page', () => {
  it('is Reporting for a viewer without the FinOps tab, and FinOps for a holder', () => {
    expect(isNavLinkActive(navPathFor('/finops/microsoft', false), '/reporting?scope=cost-centre')).toBe(true)
    expect(isNavLinkActive(navPathFor('/finops/microsoft', true), '/reporting')).toBe(false)
    expect(isNavLinkActive(navPathFor('/finops/microsoft', true), '/finops')).toBe(true)
  })

  it('leaves every other page as it is', () => {
    expect(navPathFor('/finops/campaigns', false)).toBe('/finops/campaigns')
    expect(navPathFor('/finops/microsoft-old', false)).toBe('/finops/microsoft-old')
    expect(navPathFor('/usage', false)).toBe('/usage')
  })

  const current = (finops: boolean) => {
    const session = ref({ role: 'developer', displayName: 'Ava Lindqvist', finops, reporting: { visible: true, scope: null } })
    vi.stubGlobal('useSession', () => ({ session, devLogin: vi.fn(), logout: vi.fn(), stopImpersonating: vi.fn() }))
    vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
    vi.stubGlobal('useRoute', () => ({ path: '/finops/microsoft', fullPath: '/finops/microsoft', query: {} }))
    vi.stubGlobal('useDemoFeatures', () => ({ demoCapable: ref(false) }))
    vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
    vi.stubGlobal('useLazyFetch', () => ({ data: ref({ items: [], total: 0 }), refresh: vi.fn() }))
    vi.stubGlobal('useAlertCounts', () => ({ countOf: () => 0, refresh: vi.fn() }))
    const w = mount(AppHeader, { global: { stubs: { NuxtLink, AlertsCountBadge: true } } })
    return w.findAll('nav[aria-label="Main"] a[aria-current="page"]').map((a) => a.text())
  }

  it('shows in the header for both kinds of viewer', () => {
    expect(current(false)).toEqual(['Reporting'])
    expect(current(true)).toEqual(['FinOps'])
  })
})

describe('the FinOps menu', () => {
  const menu = (features: string[], path: string) => {
    vi.stubGlobal('useRoute', () => ({ path }))
    vi.stubGlobal('useLazyFetch', () => ({ data: ref({ features }), refresh: vi.fn() }))
    const w = mount(FinopsLayout, { global: { stubs: { NuxtLink, NavAppHeader: true, NavAppFooter: true } } })
    return w.findAll('[data-testid="finops-sidebar"] a').map((a) => [a.text(), a.attributes('aria-current') ?? null])
  }

  it('offers Microsoft 365 only while the preview is on', () => {
    expect(menu(['m365-copilot'], '/finops/microsoft')).toEqual([['Opportunities', null], ['Campaigns', null], ['Practice', null], ['Microsoft 365', 'page']])
    expect(menu([], '/finops')).toEqual([['Opportunities', 'page'], ['Campaigns', null], ['Practice', null]])
  })

  it('keeps Opportunities on for a project and a person, Campaigns on for a campaign, and Practice on for its own page', () => {
    const on = (path: string) => menu([], path).filter(([, c]) => c === 'page').map(([t]) => t)
    expect(on('/finops/projects/9a1e0000-0000-4000-8000-000000000001')).toEqual(['Opportunities'])
    expect(on('/finops/people/9a1e0000-0000-4000-8000-000000000001')).toEqual(['Opportunities'])
    expect(on('/finops/campaigns/new')).toEqual(['Campaigns'])
    expect(on('/finops/practice')).toEqual(['Practice'])
  })
})

describe('the layout of the Microsoft page', () => {
  it('is the FinOps one for a FinOps holder only', async () => {
    const setPageLayout = vi.fn()
    let session: { finops?: boolean } | null = { finops: true }
    vi.stubGlobal('defineNuxtRouteMiddleware', (fn: unknown) => fn)
    vi.stubGlobal('setPageLayout', setPageLayout)
    vi.stubGlobal('useSession', () => ({ session: ref(session) }))
    const middleware = (await import('../../../app/middleware/finops-layout')).default as unknown as () => void
    middleware()
    expect(setPageLayout.mock.calls).toEqual([['finops']])
    for (const other of [{ finops: false }, {}, null]) {
      session = other
      middleware()
    }
    expect(setPageLayout).toHaveBeenCalledTimes(1)
  })
})
