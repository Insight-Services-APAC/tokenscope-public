import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ALERT_MENUS,
  ALERT_MENU_PAGES,
  ADMIN_ALERT_MENUS,
  alertMenusForAdminNav,
  alertMenusForNavLink,
  isAlertMenu,
  navLinkTarget,
} from '../../../shared/alerts/menus'
import { allAdminNavItems } from '../../../shared/nav/admin-nav'
import { ALERT_KINDS } from '../../../server/alerts/kinds'

const ROOT = resolve(__dirname, '../../..')

describe('every admin menu sits on a real admin nav item, with the same page and access', () => {
  it.each(ADMIN_ALERT_MENUS.map((m) => [m]))('%s', (menu) => {
    const page = ALERT_MENU_PAGES[menu]
    const item = allAdminNavItems().find((i) => i.testid === page.admin!.navTestid)
    expect(item, `no admin nav item "${page.admin!.navTestid}"`).toBeDefined()
    expect(item!.to.split('?')[0]).toBe(page.to.split('?')[0])
    expect(item!.access).toBe(page.admin!.access)
    expect(alertMenusForAdminNav(item!.testid)).toContain(menu)
  })

  it('Providers and Reconciliation are two lists counted on the one Providers & reconciliation tab', () => {
    expect(alertMenusForAdminNav('reconciliation').sort()).toEqual(['admin-providers', 'admin-reconciliation'])
  })

  it('a nav item with no menu carries no count', () => {
    expect(alertMenusForAdminNav('teammates')).toEqual([])
  })
})

describe('every list page exists', () => {
  it.each(ALERT_MENUS.map((m) => [m]))('%s', (menu) => {
    const path = ALERT_MENU_PAGES[menu].to.split('?')[0]!
    const candidates = [`app/pages${path}.vue`, `app/pages${path}/index.vue`]
    expect(candidates.some((c) => existsSync(resolve(ROOT, c))), `${path}: none of ${candidates.join(', ')}`).toBe(true)
  })
})

describe('the header nav links', () => {
  it('My projects: a manager\'s; Reporting: an owner\'s, with or without the owner deep link; Admin: every admin menu', () => {
    expect(alertMenusForNavLink('/projects')).toEqual(['my-projects'])
    expect(alertMenusForNavLink('/reporting')).toEqual(['business-units'])
    expect(alertMenusForNavLink('/reporting?scope=cost-centre')).toEqual(['business-units'])
    expect([...alertMenusForNavLink('/admin')].sort()).toEqual([...ADMIN_ALERT_MENUS].sort())
    expect(alertMenusForNavLink('/usage')).toEqual([])
    expect(alertMenusForNavLink('/')).toEqual([])
  })

  it('a link with a count opens the page its list is on; with none it is unchanged (#720 gap 2)', () => {
    expect(navLinkTarget('/reporting', 2)).toBe(ALERT_MENU_PAGES['business-units'].to)
    expect(navLinkTarget('/reporting?scope=cost-centre', 2)).toBe(ALERT_MENU_PAGES['business-units'].to)
    expect(navLinkTarget('/reporting', 0)).toBe('/reporting')
    expect(navLinkTarget('/projects', 3)).toBe('/projects')
    expect(navLinkTarget('/admin', 4)).toBe('/admin')
    expect(navLinkTarget('/usage', 1)).toBe('/usage')
  })

  it('every menu a page kind counts on is reachable from the header', () => {
    const reachable = new Set(['/projects', '/reporting', '/admin'].flatMap((l) => alertMenusForNavLink(l)))
    for (const k of ALERT_KINDS) {
      if (k.output !== 'page') continue
      for (const m of [k.menu, 'ownerMenu' in k ? k.ownerMenu : undefined, 'adminMenu' in k ? k.adminMenu : undefined]) {
        if (m) expect(reachable.has(m), `${k.kind} counts on ${m}`).toBe(true)
      }
    }
  })
})

describe('the lists', () => {
  it('Send to a person is on the admin lists only (PO Q2), and history only on the data health lists', () => {
    for (const m of ALERT_MENUS) {
      expect(ALERT_MENU_PAGES[m].sendable, m).toBe(!!ALERT_MENU_PAGES[m].admin)
    }
    expect(ALERT_MENUS.filter((m) => ALERT_MENU_PAGES[m].history).sort()).toEqual(['admin-diagnostics', 'admin-providers', 'admin-reconciliation'])
  })

  it('isAlertMenu names only the declared menus', () => {
    expect(isAlertMenu('my-projects')).toBe(true)
    expect(isAlertMenu('inbox')).toBe(false)
  })

  it('plain words: no em dash in a title or an empty state', () => {
    for (const m of ALERT_MENUS) {
      expect(ALERT_MENU_PAGES[m].title).not.toContain('—')
      expect(ALERT_MENU_PAGES[m].empty).not.toContain('—')
    }
  })
})
