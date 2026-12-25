import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  ADMIN_NAV,
  allAdminNavEntries,
  allAdminNavItems,
  matchAdminNavItem,
  groupForItem,
  entryForItem,
  entryTarget,
  openableItems,
  eyebrowForItem,
  roleMeetsAccess,
  policyNavItemsFor,
  navItemOffered,
  NO_OFFERS,
} from '../../../shared/nav/admin-nav'

function readdirSyncRecursive(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = resolve(dir, e.name)
    if (e.isDirectory()) return readdirSyncRecursive(full)
    return e.name.endsWith('.vue') ? [full] : []
  })
}

describe('every admin page opts into the admin route middleware', () => {
  const adminPages = readdirSyncRecursive(resolve(__dirname, '../../../app/pages/admin'))

  it('finds admin pages to check', () => {
    expect(adminPages.length).toBeGreaterThan(10)
  })

  it.each(adminPages)('%s declares middleware: admin', (file) => {
    expect(readFileSync(file, 'utf8')).toMatch(/middleware:\s*(?:'admin'|\[[^\]]*'admin'[^\]]*\])/)
  })
  it.each(adminPages)('%s leaves the breadcrumb trail to the admin layout', (file) => {
    expect(readFileSync(file, 'utf8')).not.toMatch(/<UiPageHead[^>]*[\s:]crumbs=/)
  })
})

describe('every nav item points at a page that exists', () => {
  const pagesRoot = resolve(__dirname, '../../../app/pages')

  it.each(allAdminNavItems().map((i) => [i.label, i.to] as const))('%s -> %s', (_label, to) => {
    const path = String(to).split('?')[0]!.replace(/^\/+|\/+$/g, '')
    const candidates = [`${path}.vue`, `${path}/index.vue`]
    const found = candidates.some((c) => existsSync(resolve(pagesRoot, c)))
    expect(found, `no page file for ${to} (looked for ${candidates.join(', ')})`).toBe(true)
  })
})

describe('matchAdminNavItem — longest-prefix active item', () => {
  it('maps the hub root to Overview', () => {
    expect(matchAdminNavItem('/admin')?.testid).toBe('overview')
    expect(matchAdminNavItem('/admin/')?.testid).toBe('overview')
  })

  it('prefers Regions over Overview for a region detail route', () => {
    expect(matchAdminNavItem('/admin/regions/abc-123')?.testid).toBe('regions')
    expect(matchAdminNavItem('/admin/regions')?.testid).toBe('regions')
  })

  it('Providers and Reconciliation are one tab: every ?tab= of the page is the same item', () => {
    for (const q of ['', '?tab=providers', '?tab=runs', '?tab=records']) {
      expect(matchAdminNavItem(`/admin/reconciliation${q}`)?.testid).toBe('reconciliation')
    }
  })

  it('the other pages of a sidebar entry resolve to their own tab, and to the same entry', () => {
    expect(entryForItem(matchAdminNavItem('/admin/usage-flags'))?.testid).toBe('providers')
    expect(entryForItem(matchAdminNavItem('/admin/policies/provider-governance'))?.testid).toBe('providers')
    expect(entryForItem(matchAdminNavItem('/admin/project-requests/9a1e0000-0000-4000-8000-000000000001'))?.testid).toBe('projects')
    expect(entryForItem(matchAdminNavItem('/admin/workers'))?.testid).toBe('health')
    expect(entryForItem(matchAdminNavItem('/admin/diagnostics'))?.testid).toBe('health')
  })

  it('returns null for a non-admin path', () => {
    expect(matchAdminNavItem('/reporting')).toBeNull()
  })

  it('Overview matches ONLY exactly — never swallows an admin route not in the nav', () => {
    expect(matchAdminNavItem('/admin/help')).toBeNull()
    expect(matchAdminNavItem('/admin/some-future-unlisted-page')).toBeNull()
    expect(matchAdminNavItem('/admin')?.testid).toBe('overview')
  })

  it('every nav item resolves to itself', () => {
    for (const item of allAdminNavItems()) {
      expect(matchAdminNavItem(item.to)?.to).toBe(item.to)
    }
  })
})

describe('groupForItem', () => {
  it('finds the containing group', () => {
    const teammates = allAdminNavItems().find((i) => i.testid === 'teammates')!
    expect(groupForItem(teammates)?.label).toBe('People')
  })
  it('null in → null out', () => {
    expect(groupForItem(null)).toBeNull()
  })
})

describe('roleMeetsAccess', () => {
  it('platform-admin satisfies every access level', () => {
    for (const a of ['admin', 'org-wide', 'platform'] as const) {
      expect(roleMeetsAccess('platform-admin', a)).toBe(true)
    }
  })
  it('a retired role satisfies NO access level — org-wide is platform-admin alone', () => {
    for (const a of ['admin', 'org-wide', 'platform'] as const) {
      expect(roleMeetsAccess('global-finops', a)).toBe(false)
    }
  })
  it('region admin satisfies only admin', () => {
    expect(roleMeetsAccess('admin', 'admin')).toBe(true)
    expect(roleMeetsAccess('admin', 'org-wide')).toBe(false)
    expect(roleMeetsAccess('admin', 'platform')).toBe(false)
  })
  it('non-admin roles satisfy nothing', () => {
    for (const a of ['admin', 'org-wide', 'platform'] as const) {
      expect(roleMeetsAccess('developer', a)).toBe(false)
      expect(roleMeetsAccess(null, a)).toBe(false)
    }
  })
})

describe('IA invariants', () => {
  it('the first group is the ungrouped Overview home', () => {
    expect(ADMIN_NAV[0]!.label).toBeNull()
    expect(ADMIN_NAV[0]!.entries).toHaveLength(1)
    expect(ADMIN_NAV[0]!.entries[0]!.items[0]!.to).toBe('/admin')
  })
  it('every item has a unique route and testid', () => {
    const items = allAdminNavItems()
    expect(new Set(items.map((i) => i.to)).size).toBe(items.length)
    expect(new Set(items.map((i) => i.testid)).size).toBe(items.length)
  })
})

describe('policyNavItemsFor — the System "editable settings" links', () => {
  const policies = [
    'report-access', 'detection-thresholds', 'project-lifecycle', 'directory-exclusions',
    'rate-cards', 'provider-governance', 'classification', 'client-connection', 'preview-features', 'feedback-settings',
  ].map((id) => allAdminNavItems().find((i) => i.testid === id)!)

  it('offers a platform admin every Policies page, in sidebar order', () => {
    expect(policyNavItemsFor('platform-admin', { previewFeatures: true }).map((i) => i.to)).toEqual(
      policies.map((i) => i.to),
    )
    expect(policyNavItemsFor('platform-admin').map((i) => i.to)).toEqual(
      policies.filter((i) => i.requiresOffer === undefined).map((i) => i.to),
    )
    expect(policyNavItemsFor('platform-admin').map((i) => i.to)).toEqual(
      expect.arrayContaining(['/admin/policies/provider-governance', '/admin/policies/client-connection']),
    )
  })

  it('offers a region admin only the pages a region admin can open', () => {
    const tos = policyNavItemsFor('admin').map((i) => i.to)
    expect(tos).toEqual(policies.filter((i) => i.access === 'admin').map((i) => i.to))
    expect(tos).not.toContain('/admin/policies/client-connection')
  })

  it('offers a non-admin nothing', () => {
    expect(policyNavItemsFor('developer')).toEqual([])
    expect(policyNavItemsFor(null)).toEqual([])
  })
})

describe('Preview features nav item (#664): hidden, not locked, unless offered', () => {
  const item = allAdminNavItems().find((i) => i.testid === 'preview-features')!

  it('exists, is platform-only and gated on the deployment offer', () => {
    expect(item.to).toBe('/admin/policies/preview-features')
    expect(item.access).toBe('platform')
    expect(item.requiresOffer).toBe('preview-features')
  })

  it('is absent from every role when the deployment does not offer previews', () => {
    expect(navItemOffered(item, NO_OFFERS)).toBe(false)
    for (const role of ['platform-admin', 'admin', 'developer']) {
      expect(policyNavItemsFor(role).map((i) => i.to)).not.toContain(item.to)
    }
  })

  it('is listed for a platform admin only when offered', () => {
    expect(navItemOffered(item, { previewFeatures: true })).toBe(true)
    expect(policyNavItemsFor('platform-admin', { previewFeatures: true }).map((i) => i.to)).toContain(item.to)
    expect(policyNavItemsFor('admin', { previewFeatures: true }).map((i) => i.to)).not.toContain(item.to)
  })

  it('every item with no offer of its own is unaffected by the offers', () => {
    for (const i of allAdminNavItems().filter((x) => x.requiresOffer === undefined)) {
      expect(navItemOffered(i, NO_OFFERS)).toBe(true)
    }
    expect(allAdminNavItems().filter((x) => x.requiresOffer !== undefined).map((x) => x.testid).sort()).toEqual([
      'agents',
      'assignments',
      'preview-features',
    ])
  })
})

describe('Assignments nav item (issue 676): a link out of the Admin area, hidden while the preview is off', () => {
  const item = allAdminNavItems().find((i) => i.testid === 'assignments')!

  it('links to the one Assignments screen, which is not an Admin page', () => {
    expect(item.to).toBe('/assignments')
    expect(item.access).toBe('admin')
    expect(item.requiresOffer).toBe('assignments')
    expect(existsSync(resolve(__dirname, '../../../app/pages/admin/assignments.vue'))).toBe(false)
    expect(existsSync(resolve(__dirname, '../../../app/pages/admin/assignments'))).toBe(false)
  })

  it('is hidden unless the `ai-budget` preview is on, whatever else is offered', () => {
    expect(navItemOffered(item, NO_OFFERS)).toBe(false)
    expect(navItemOffered(item, { previewFeatures: true })).toBe(false)
    expect(navItemOffered(item, { previewFeatures: false, assignments: true })).toBe(true)
  })

  it('does not make the Preview features page appear', () => {
    const preview = allAdminNavItems().find((i) => i.testid === 'preview-features')!
    expect(navItemOffered(preview, { previewFeatures: false, assignments: true })).toBe(false)
  })
})

describe('one sidebar of 19 entries in five groups (issue 835)', () => {
  it('has 19 entries, in the groups People, Organisation, Data, Settings, Operations after the ungrouped Overview', () => {
    expect(allAdminNavEntries()).toHaveLength(19)
    expect(ADMIN_NAV.map((g) => g.label)).toEqual([null, 'People', 'Organisation', 'Data', 'Settings', 'Operations'])
  })

  it('names the pages, not the tabs: Roles & terms is a help link, not an entry', () => {
    expect(allAdminNavEntries().map((e) => e.label)).not.toContain('Roles & terms')
    expect(allAdminNavItems().map((i) => i.to)).not.toContain('/admin/help')
  })

  it('every entry and every tab has a unique testid and every page keeps one address', () => {
    expect(new Set(allAdminNavEntries().map((e) => e.testid)).size).toBe(19)
    const tos = allAdminNavItems().map((i) => i.to)
    expect(new Set(tos).size).toBe(tos.length)
  })

  it('the sidebar entry opens the first tab this role can open', () => {
    const placement = allAdminNavEntries().find((e) => e.testid === 'placement')!
    expect(entryTarget(placement, 'platform-admin', NO_OFFERS)).toBe('/admin/org-setup')
    expect(entryTarget(placement, 'admin', NO_OFFERS)).toBe('/admin/policies/directory-exclusions')
  })

  it('a region admin opens exactly the pages they could open before, no more', () => {
    const before = [
      '/admin', '/admin/users', '/admin/grants', '/admin/instances', '/admin/regions', '/admin/projects',
      '/admin/project-requests', '/admin/activity-tags', '/assignments', '/admin/reconciliation', '/admin/usage-flags',
      '/admin/policies/detection-thresholds', '/admin/policies/project-lifecycle', '/admin/policies/directory-exclusions',
      '/admin/rate-cards', '/admin/diagnostics', '/admin/workers', '/admin/audit', '/admin/system',
    ].sort()
    const offers = { previewFeatures: true, assignments: true }
    const after = allAdminNavEntries().flatMap((e) => openableItems(e, 'admin', offers)).map((i) => i.to).sort()
    expect(after).toEqual(before)
  })

  it('a platform admin opens every page', () => {
    const offers = { previewFeatures: true, assignments: true, agentCost: true }
    const after = allAdminNavEntries().flatMap((e) => openableItems(e, 'platform-admin', offers))
    expect(after).toHaveLength(allAdminNavItems().length)
  })

  it('an entry whose every tab is closed to a region admin is locked, not missing', () => {
    for (const id of ['report-access', 'client-connection']) {
      const e = allAdminNavEntries().find((x) => x.testid === id)!
      expect(openableItems(e, 'admin', { previewFeatures: true })).toEqual([])
    }
  })
})

describe('one eyebrow per group (issue 835)', () => {
  const root = resolve(__dirname, '../../../app/pages')

  function pageFile(to: string): string {
    const path = to.split('?')[0]!.replace(/^\/+|\/+$/g, '')
    return [`${path}.vue`, `${path}/index.vue`].map((c) => resolve(root, c)).find((f) => existsSync(f))!
  }
  function eyebrowOf(file: string): string | null {
    return /<UiPageHead[^>]*?eyebrow="([^"]+)"/s.exec(readFileSync(file, 'utf8'))?.[1] ?? null
  }

  it.each(allAdminNavItems().map((i) => [i.to, i] as const))('%s carries its group as the eyebrow', (_to, item) => {
    expect(eyebrowOf(pageFile(item.to))).toBe(eyebrowForItem(item))
  })

  it.each(
    (allAdminNavEntries().find((e) => e.testid === 'placement')?.items ?? []).map((i) => [i.to, i.label] as const),
  )('the Placement page %s is titled with its tab name, %s', (to, label) => {
    const src = readFileSync(pageFile(to), 'utf8')
    expect(/<UiPageHead[^>]*?\btitle="([^"]+)"/s.exec(src)?.[1]).toBe(label)
  })

  it.each([
    ['regions/[id].vue', 'Organisation'],
    ['admin/project-requests/[id].vue', 'Organisation'],
    ['admin/help.vue', 'Help'],
  ])('%s', (file, want) => {
    const f = file.startsWith('admin/') ? resolve(root, file) : resolve(root, 'admin', file)
    expect(eyebrowOf(f)).toBe(want)
  })

  it('the groups own one word each', () => {
    expect(new Set(ADMIN_NAV.map((g) => g.label)).size).toBe(ADMIN_NAV.length)
    expect(groupForItem(allAdminNavItems().find((i) => i.testid === 'usage-flags')!)?.label).toBe('Data')
  })
})

describe('Agents tab (agent run cost)', () => {
  const item = allAdminNavItems().find((i) => i.testid === 'agents')!

  it('sits under Projects, is for admins, and shows only when agent run cost is on', () => {
    expect(item.to).toBe('/admin/agents')
    expect(item.access).toBe('admin')
    expect(entryForItem(item)?.testid).toBe('projects')
    expect(navItemOffered(item, NO_OFFERS)).toBe(false)
    expect(navItemOffered(item, { ...NO_OFFERS, agentCost: true })).toBe(true)
  })
})
