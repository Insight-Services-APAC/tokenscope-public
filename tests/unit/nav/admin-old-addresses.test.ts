import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { allAdminNavItems, matchAdminNavItem, entryForItem } from '../../../shared/nav/admin-nav'

const OLD_ADDRESSES = [
  '/admin',
  '/admin/users',
  '/admin/grants',
  '/admin/instances',
  '/admin/regions',
  '/admin/projects',
  '/admin/project-requests',
  '/admin/project-managers',
  '/admin/department-map',
  '/admin/org-setup',
  '/admin/placement-check',
  '/admin/activity-tags',
  '/assignments',
  '/admin/reconciliation?tab=providers',
  '/admin/reconciliation',
  '/admin/usage-flags',
  '/admin/policies/report-access',
  '/admin/policies/detection-thresholds',
  '/admin/policies/project-lifecycle',
  '/admin/policies/directory-exclusions',
  '/admin/rate-cards',
  '/admin/policies/provider-governance',
  '/admin/policies/client-connection',
  '/admin/policies/preview-features',
  '/admin/diagnostics',
  '/admin/workers',
  '/admin/audit',
  '/admin/system',
  '/admin/help',
  '/admin/regions/9a1e0000-0000-4000-8000-000000000001',
  '/admin/project-requests/9a1e0000-0000-4000-8000-000000000002',
  '/admin/region',
  '/admin/settings',
  '/admin/policies',
  '/admin/policies/report-visibility',
] as const

const REDIRECT_PAGES: Record<string, { mustContain: string; lands: string }> = {
  '/admin/region': { mustContain: '/admin/regions', lands: '/admin/regions' },
  '/admin/settings': { mustContain: 'settingsRedirectFor', lands: '/admin/system' },
  '/admin/policies': { mustContain: '/admin/policies/report-access', lands: '/admin/policies/report-access' },
  '/admin/policies/report-visibility': { mustContain: '/admin/policies/report-access', lands: '/admin/policies/report-access' },
}

const PAGES = resolve(__dirname, '../../../app/pages')

function pageFileFor(address: string): string | null {
  const path = address.split('?')[0]!.replace(/^\/+|\/+$/g, '')
  const segs = path.split('/')
  const candidates = [`${path}.vue`, `${path}/index.vue`, `${segs.slice(0, -1).join('/')}/[id].vue`]
  const found = candidates.map((c) => resolve(PAGES, c)).find((f) => existsSync(f))
  return found ?? null
}

describe('every pre-change admin address still opens', () => {
  it.each(OLD_ADDRESSES.map((a) => [a]))('%s has a page', (address) => {
    expect(pageFileFor(address), `no page serves ${address}`).not.toBeNull()
  })

  it.each(OLD_ADDRESSES.filter((a) => a !== '/admin/help').map((a) => [a]))('%s is inside a sidebar entry or redirects to one', (address) => {
    const file = pageFileFor(address)!
    const src = readFileSync(file, 'utf8')
    const direct = matchAdminNavItem(address)
    if (direct) {
      expect(entryForItem(direct), `${address} matches a nav item that belongs to no entry`).not.toBeNull()
      if (!address.includes('9a1e0000')) expect(direct.to.split('?')[0]).toBe(address.split('?')[0])
      return
    }
    const landing = REDIRECT_PAGES[address]
    expect(landing, `${address} is not a nav page and not a known redirect page`).toBeDefined()
    expect(src).toContain('navigateTo(')
    expect(src).toContain(landing!.mustContain)
    expect(matchAdminNavItem(landing!.lands), `${address} lands on ${landing!.lands}, which is in no entry`).not.toBeNull()
  })

  it('every old sidebar href is still a tab of some entry (the sidebar names pages, the tabs keep the addresses)', () => {
    const tabs = new Set(allAdminNavItems().map((i) => i.to))
    const missing = OLD_ADDRESSES.filter(
      (a) => !a.includes('9a1e0000') && !['/admin/help', '/admin/region', '/admin/settings', '/admin/policies', '/admin/policies/report-visibility'].includes(a),
    )
      .map((a) => (a === '/admin/reconciliation?tab=providers' ? '/admin/reconciliation' : a))
      .filter((a) => !tabs.has(a))
    expect(missing).toEqual([])
  })

  it('the old Providers bookmark keeps its query: no redirect strips it, and the page selects the tab from it', () => {
    const address = '/admin/reconciliation?tab=providers'
    expect(REDIRECT_PAGES[address]).toBeUndefined()
    expect(matchAdminNavItem(address)?.to).toBe('/admin/reconciliation')
    const src = readFileSync(pageFileFor(address)!, 'utf8')
    expect(src).toContain("TAB_KEYS = ['runs', 'records', 'providers']")
    expect(src).toContain('tabRoute.query.tab')
    expect(src).not.toMatch(/navigateTo\(/)
  })

  it('the help page is the foot link, not an entry', () => {
    expect(matchAdminNavItem('/admin/help')).toBeNull()
    expect(readFileSync(resolve(__dirname, '../../../app/components/admin/AdminSidebar.vue'), 'utf8')).toContain('to="/admin/help"')
  })
})
