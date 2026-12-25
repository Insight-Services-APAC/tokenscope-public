import type { AdminAccess } from '../nav/admin-nav'

export const ALERT_MENUS = [
  'my-projects',
  'business-units',
  'admin-projects',
  'admin-project-requests',
  'admin-usage-flags',
  'admin-reconciliation',
  'admin-providers',
  'admin-diagnostics',
  'admin-feedback',
] as const
export type AlertMenu = (typeof ALERT_MENUS)[number]

export interface AlertMenuPage {
  to: string
  title: string
  admin?: { access: AdminAccess; navTestid: string }
  history: boolean
  sendable: boolean
  empty: string
}

export const ALERT_MENU_PAGES: Record<AlertMenu, AlertMenuPage> = {
  'my-projects': {
    to: '/projects',
    title: 'Projects that need you',
    history: false,
    sendable: false,
    empty: 'None of your projects needs you now.',
  },
  'business-units': {
    to: '/reporting?scope=cost-centre',
    title: 'Projects over budget or nearly used',
    history: false,
    sendable: false,
    empty: 'No project in your Business Unit is over budget or nearly used.',
  },
  'admin-projects': {
    to: '/admin/projects',
    title: 'Projects with nobody to tell',
    admin: { access: 'admin', navTestid: 'projects' },
    history: false,
    sendable: true,
    empty: 'Every project over budget has a manager or a Business Unit owner.',
  },
  'admin-project-requests': {
    to: '/admin/project-requests',
    title: 'Requests waiting',
    admin: { access: 'admin', navTestid: 'project-requests' },
    history: false,
    sendable: true,
    empty: 'No requests are waiting.',
  },
  'admin-usage-flags': {
    to: '/admin/usage-flags',
    title: 'Usage flags',
    admin: { access: 'admin', navTestid: 'usage-flags' },
    history: false,
    sendable: true,
    empty: 'No usage flags are waiting.',
  },
  'admin-reconciliation': {
    to: '/admin/reconciliation',
    title: 'Needs attention',
    admin: { access: 'admin', navTestid: 'reconciliation' },
    history: true,
    sendable: true,
    empty: 'Nothing here needs attention.',
  },
  'admin-providers': {
    to: '/admin/reconciliation?tab=providers',
    title: 'Needs attention',
    admin: { access: 'admin', navTestid: 'reconciliation' },
    history: true,
    sendable: true,
    empty: 'Nothing here needs attention.',
  },
  'admin-diagnostics': {
    to: '/admin/diagnostics',
    title: 'Data health this week',
    admin: { access: 'admin', navTestid: 'diagnostics' },
    history: true,
    sendable: true,
    empty: 'No data health condition this week.',
  },
  'admin-feedback': {
    to: '/admin/feedback',
    title: 'New feedback',
    admin: { access: 'platform', navTestid: 'feedback' },
    history: false,
    sendable: true,
    empty: 'No new feedback.',
  },
}

export const COUNT_ONLY_KEYS = ['placement-decisions', 'sort-my-work'] as const
export type CountOnlyKey = (typeof COUNT_ONLY_KEYS)[number]
export type CountKey = AlertMenu | CountOnlyKey

export function countOnlyKeysForAdminNav(navTestid: string): CountOnlyKey[] {
  return navTestid === 'org-setup' ? ['placement-decisions'] : []
}

export function countOnlyKeysForNavLink(to: string): CountOnlyKey[] {
  return to.split('?')[0] === '/admin' ? ['placement-decisions'] : []
}

export function isAlertMenu(s: string): s is AlertMenu {
  return (ALERT_MENUS as readonly string[]).includes(s)
}

export function alertMenusForAdminNav(navTestid: string): AlertMenu[] {
  return ALERT_MENUS.filter((m) => ALERT_MENU_PAGES[m].admin?.navTestid === navTestid)
}

export const ADMIN_ALERT_MENUS: readonly AlertMenu[] = ALERT_MENUS.filter((m) => ALERT_MENU_PAGES[m].admin)

export function alertMenusForNavLink(to: string): readonly AlertMenu[] {
  const path = to.split('?')[0]
  if (path === '/projects') return ['my-projects']
  if (path === '/reporting') return ['business-units']
  if (path === '/admin') return ADMIN_ALERT_MENUS
  return []
}

export function navLinkTarget(to: string, count: number): string {
  if (count <= 0) return to
  const menus = alertMenusForNavLink(to)
  if (menus.length !== 1) return to
  const page = ALERT_MENU_PAGES[menus[0]!].to
  return to.split('?')[0] === page.split('?')[0] ? page : to
}

export interface AlertListLine {
  kind: string
  label: string
  subjectKey: string
  conditionId: string
  projectId: string | null
  regionId: string | null
  teammateId: string | null
  line: string
  href: string | null
  facts: Record<string, unknown>
  openedAt: string
  lastSeenAt: string
  clearedAt: string | null
  episodes: number
  sent: Array<{ to: string; by: string | null; at: string }>
  countKey: string
}
