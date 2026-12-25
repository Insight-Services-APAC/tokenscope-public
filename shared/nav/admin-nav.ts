export type AdminAccess = 'admin' | 'org-wide' | 'platform'

export interface AdminNavItem {
  label: string
  to: string
  match?: string
  exact?: boolean
  query?: Record<string, string>
  access: AdminAccess
  requiresOffer?: 'preview-features' | 'assignments' | 'agent-cost'
  icon: string
  testid: string
}

export interface AdminNavEntry {
  label: string
  testid: string
  icon: string
  items: AdminNavItem[]
}

export interface AdminNavGroup {
  label: string | null
  entries: AdminNavEntry[]
}

export const ADMIN_HOME_EYEBROW = 'Admin'
export const ADMIN_HELP_EYEBROW = 'Help'

export const ADMIN_NAV: AdminNavGroup[] = [
  {
    label: null,
    entries: [
      {
        label: 'Overview', testid: 'overview', icon: 'home',
        items: [{ label: 'Overview', to: '/admin', match: '/admin', exact: true, access: 'admin', icon: 'home', testid: 'overview' }],
      },
    ],
  },
  {
    label: 'People',
    entries: [
      {
        label: 'Teammates', testid: 'teammates', icon: 'people',
        items: [{ label: 'Teammates', to: '/admin/users', access: 'admin', icon: 'people', testid: 'teammates' }],
      },
      {
        label: 'Devices & connections', testid: 'devices', icon: 'device',
        items: [
          { label: 'Devices', to: '/admin/instances', access: 'admin', icon: 'device', testid: 'devices' },
          { label: 'Connections', to: '/admin/grants', access: 'admin', icon: 'link', testid: 'connections' },
        ],
      },
    ],
  },
  {
    label: 'Organisation',
    entries: [
      {
        label: 'Regions & Business Units', testid: 'regions', icon: 'globe',
        items: [{ label: 'Regions & Business Units', to: '/admin/regions', access: 'admin', icon: 'globe', testid: 'regions' }],
      },
      {
        label: 'Projects', testid: 'projects', icon: 'folder',
        items: [
          { label: 'Projects', to: '/admin/projects', access: 'admin', icon: 'folder', testid: 'projects' },
          { label: 'Project requests', to: '/admin/project-requests', access: 'admin', icon: 'folder', testid: 'project-requests' },
          { label: 'Project managers', to: '/admin/project-managers', access: 'platform', icon: 'people', testid: 'project-managers' },
          { label: 'Agents', to: '/admin/agents', access: 'admin', requiresOffer: 'agent-cost', icon: 'folder', testid: 'agents' },
        ],
      },
      {
        label: 'Placement', testid: 'placement', icon: 'tree',
        items: [
          { label: 'Decisions', to: '/admin/org-setup', access: 'platform', icon: 'tree', testid: 'org-setup' },
          { label: 'Rules', to: '/admin/department-map', access: 'org-wide', icon: 'tree', testid: 'region-rules' },
          { label: 'Check', to: '/admin/placement-check', access: 'platform', icon: 'scale', testid: 'placement-check' },
          { label: 'Directory', to: '/admin/policies/directory-exclusions', access: 'admin', icon: 'people', testid: 'directory-exclusions' },
        ],
      },
      {
        label: 'Activity tags', testid: 'activity-tags', icon: 'tag',
        items: [{ label: 'Activity tags', to: '/admin/activity-tags', access: 'admin', icon: 'tag', testid: 'activity-tags' }],
      },
      {
        label: 'Assignments', testid: 'assignments', icon: 'people',
        items: [{ label: 'Assignments', to: '/assignments', access: 'admin', requiresOffer: 'assignments', icon: 'people', testid: 'assignments' }],
      },
    ],
  },
  {
    label: 'Data',
    entries: [
      {
        label: 'Providers & reconciliation', testid: 'providers', icon: 'providers',
        items: [
          { label: 'Providers & reconciliation', to: '/admin/reconciliation', access: 'admin', icon: 'providers', testid: 'reconciliation' },
          { label: 'Provider governance', to: '/admin/policies/provider-governance', access: 'org-wide', icon: 'shield', testid: 'provider-governance' },
          { label: 'Usage flags', to: '/admin/usage-flags', access: 'admin', icon: 'pulse', testid: 'usage-flags' },
        ],
      },
      {
        label: 'Rate cards', testid: 'rate-cards', icon: 'price',
        items: [{ label: 'Rate cards', to: '/admin/rate-cards', access: 'admin', icon: 'price', testid: 'rate-cards' }],
      },
    ],
  },
  {
    label: 'Settings',
    entries: [
      {
        label: 'Report access', testid: 'report-access', icon: 'sliders',
        items: [{ label: 'Report access', to: '/admin/policies/report-access', access: 'org-wide', icon: 'sliders', testid: 'report-access' }],
      },
      {
        label: 'Thresholds & lifecycle', testid: 'thresholds', icon: 'pulse',
        items: [
          { label: 'Detection thresholds', to: '/admin/policies/detection-thresholds', access: 'admin', icon: 'pulse', testid: 'detection-thresholds' },
          { label: 'Project lifecycle', to: '/admin/policies/project-lifecycle', access: 'admin', icon: 'folder', testid: 'project-lifecycle' },
          { label: 'Classification', to: '/admin/policies/classification', access: 'platform', icon: 'sliders', testid: 'classification' },
        ],
      },
      {
        label: 'Client connection', testid: 'client-connection', icon: 'link',
        items: [{ label: 'Client connection', to: '/admin/policies/client-connection', access: 'platform', icon: 'link', testid: 'client-connection' }],
      },
      {
        label: 'Preview features', testid: 'preview-features', icon: 'sliders',
        items: [{ label: 'Preview features', to: '/admin/policies/preview-features', access: 'platform', requiresOffer: 'preview-features', icon: 'sliders', testid: 'preview-features' }],
      },
      {
        label: 'Feedback settings', testid: 'feedback-settings', icon: 'sliders',
        items: [{ label: 'Feedback settings', to: '/admin/policies/feedback', access: 'platform', icon: 'sliders', testid: 'feedback-settings' }],
      },
    ],
  },
  {
    label: 'Operations',
    entries: [
      {
        label: 'Feedback', testid: 'feedback', icon: 'list',
        items: [{ label: 'Feedback', to: '/admin/feedback', access: 'platform', icon: 'list', testid: 'feedback' }],
      },
      {
        label: 'Health', testid: 'health', icon: 'pulse',
        items: [
          { label: 'Diagnostics', to: '/admin/diagnostics', access: 'admin', icon: 'pulse', testid: 'diagnostics' },
          { label: 'Worker controls', to: '/admin/workers', access: 'admin', icon: 'sliders', testid: 'worker-controls' },
        ],
      },
      {
        label: 'Audit log', testid: 'audit', icon: 'list',
        items: [{ label: 'Audit log', to: '/admin/audit', access: 'admin', icon: 'list', testid: 'audit' }],
      },
      {
        label: 'System', testid: 'system', icon: 'system',
        items: [
          { label: 'System', to: '/admin/system', access: 'admin', icon: 'system', testid: 'system' },
          { label: 'System access', to: '/admin/system-access', access: 'platform', icon: 'shield', testid: 'system-access' },
        ],
      },
    ],
  },
]

export function allAdminNavEntries(): AdminNavEntry[] {
  return ADMIN_NAV.flatMap((g) => g.entries)
}

export function allAdminNavItems(): AdminNavItem[] {
  return allAdminNavEntries().flatMap((e) => e.items)
}

export function roleMeetsAccess(role: string | null | undefined, access: AdminAccess): boolean {
  if (role === 'platform-admin') return true
  if (access === 'platform') return false
  // why(rbac): org-wide is platform-admin only; it stays its own arm so it is never widened to region admins.
  if (access === 'org-wide') return false
  return role === 'admin'
}

export function matchAdminNavItem(pathOrFullPath: string): AdminNavItem | null {
  const qIdx = pathOrFullPath.indexOf('?')
  const rawPath = qIdx === -1 ? pathOrFullPath : pathOrFullPath.slice(0, qIdx)
  const query = new URLSearchParams(qIdx === -1 ? '' : pathOrFullPath.slice(qIdx + 1))
  const clean = rawPath.replace(/\/+$/, '') || '/'
  let best: AdminNavItem | null = null
  let bestPathLen = -1
  let bestHasQuery = false
  for (const item of allAdminNavItems()) {
    const matchPath = item.match ?? item.to
    const m = (matchPath.split('?')[0] ?? '').replace(/\/+$/, '') || '/'
    const pathMatch = item.exact ? clean === m : clean === m || clean.startsWith(m + '/')
    if (!pathMatch) continue
    if (item.query) {
      const qOk = Object.keys(item.query).every((k) => (query.get(k) ?? '') === item.query![k])
      if (!qOk) continue
    }
    const hasQuery = !!item.query
    if (m.length > bestPathLen || (m.length === bestPathLen && hasQuery && !bestHasQuery)) {
      best = item
      bestPathLen = m.length
      bestHasQuery = hasQuery
    }
  }
  return best
}

const POLICY_TESTIDS = [
  'report-access',
  'detection-thresholds',
  'project-lifecycle',
  'directory-exclusions',
  'rate-cards',
  'provider-governance',
  'classification',
  'client-connection',
  'preview-features',
  'feedback-settings',
] as const

export function policyNavItemsFor(
  role: string | null | undefined,
  offers: AdminNavOffers = NO_OFFERS,
): AdminNavItem[] {
  const all = allAdminNavItems()
  return POLICY_TESTIDS.flatMap((id) => all.filter((i) => i.testid === id)).filter(
    (i) => navItemOffered(i, offers) && roleMeetsAccess(role, i.access),
  )
}

export function policyLinkLabel(item: AdminNavItem): string {
  const entry = entryForItem(item)
  if (!entry || entry.items.length === 1 || entry.label === item.label) return item.label
  return `${entry.label}, ${item.label}`
}

export interface AdminNavOffers {
  previewFeatures: boolean
  assignments?: boolean
  agentCost?: boolean
}
export const NO_OFFERS: AdminNavOffers = { previewFeatures: false, assignments: false, agentCost: false }

export function navItemOffered(item: AdminNavItem, offers: AdminNavOffers): boolean {
  if (item.requiresOffer === 'preview-features') return offers.previewFeatures
  if (item.requiresOffer === 'assignments') return offers.assignments === true
  if (item.requiresOffer === 'agent-cost') return offers.agentCost === true
  return true
}

export function entryForItem(item: AdminNavItem | null): AdminNavEntry | null {
  if (!item) return null
  return allAdminNavEntries().find((e) => e.items.includes(item)) ?? null
}

export function groupForItem(item: AdminNavItem | null): AdminNavGroup | null {
  if (!item) return null
  return ADMIN_NAV.find((g) => g.entries.some((e) => e.items.includes(item))) ?? null
}

export function eyebrowForItem(item: AdminNavItem): string {
  return groupForItem(item)?.label ?? ADMIN_HOME_EYEBROW
}

export function openableItems(entry: AdminNavEntry, role: string | null | undefined, offers: AdminNavOffers): AdminNavItem[] {
  return entry.items.filter((i) => navItemOffered(i, offers) && roleMeetsAccess(role, i.access))
}

export function entryTarget(entry: AdminNavEntry, role: string | null | undefined, offers: AdminNavOffers): string {
  return (openableItems(entry, role, offers)[0] ?? entry.items[0]!).to
}
