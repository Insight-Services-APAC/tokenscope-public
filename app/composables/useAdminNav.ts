import { computed, watch } from 'vue'
import {
  ADMIN_NAV,
  matchAdminNavItem,
  groupForItem,
  entryForItem,
  entryTarget,
  openableItems,
  navItemOffered,
  type AdminNavEntry,
  type AdminNavItem,
} from '#shared/nav/admin-nav'
import { roleLabel } from '#shared/auth/roles'
import type { Crumb } from '../components/ui/Breadcrumb.vue'

export interface AdminNavTabView extends AdminNavItem {
  active: boolean
}

export interface AdminNavEntryView {
  label: string
  testid: string
  icon: string
  to: string
  active: boolean
  locked: boolean
  lockHint: string | null
  tabs: AdminNavTabView[]
}

export function useAdminNav() {
  const route = useRoute()
  const { role } = useAdminAccess()
  const offers = useAdminNavOffers()

  const crumbTail = useState<Crumb[]>('ts:admin:crumb-tail', () => [])

  const drawerOpen = useState<boolean>('ts:admin:drawer', () => false)

  watch(
    () => route.path,
    () => {
      crumbTail.value = []
      drawerOpen.value = false
    },
  )

  const current = computed(() => matchAdminNavItem(route.fullPath))

  function hintFor(entry: AdminNavEntry): string | null {
    const open = openableItems(entry, role.value, offers.value)
    if (open.length > 0) return null
    const items = entry.items.filter((i) => navItemOffered(i, offers.value))
    const need = items.some((i) => i.access === 'admin') ? 'admin' : 'platform-admin'
    return `Requires: ${roleLabel(need)}`
  }

  const currentEntry = computed(() => entryForItem(current.value))

  const groups = computed(() =>
    ADMIN_NAV.map((g) => ({
      label: g.label,
      entries: g.entries
        .filter((e) => e.items.some((i) => navItemOffered(i, offers.value)))
        .map<AdminNavEntryView>((e) => {
          const open = openableItems(e, role.value, offers.value)
          const locked = open.length === 0
          return {
            label: e.label,
            testid: e.testid,
            icon: e.icon,
            to: entryTarget(e, role.value, offers.value),
            active: currentEntry.value === e,
            locked,
            lockHint: locked ? hintFor(e) : null,
            tabs: open.map((i) => ({ ...i, active: current.value === i })),
          }
        }),
    })),
  )

  const PINNED_CRUMBS: Record<string, string> = { '/admin/help': 'Roles & terms' }

  const breadcrumbs = computed<Crumb[]>(() => {
    const item = current.value
    const base: Crumb[] = [{ label: 'Admin', to: '/admin' }]
    const tail = crumbTail.value
    if (!item) {
      const pinned = PINNED_CRUMBS[route.path]
      if (pinned) base.push({ label: pinned, to: route.path })
      return [...base, ...tail]
    }
    const entry = entryForItem(item)
    const group = groupForItem(item)
    if (item.to === '/admin') return [...base, ...tail]
    if (group?.label) {
      const first = group.entries.find((e) => e.items.some((i) => navItemOffered(i, offers.value)))
      base.push({ label: group.label, to: first ? entryTarget(first, role.value, offers.value) : item.to })
    }
    if (entry && entry.label !== item.label) base.push({ label: entry.label, to: entryTarget(entry, role.value, offers.value) })
    base.push({ label: item.label, to: item.to })
    return [...base, ...tail]
  })

  return { groups, current, breadcrumbs, crumbTail, drawerOpen }
}

export function useAdminBreadcrumbTail() {
  const crumbTail = useState<Crumb[]>('ts:admin:crumb-tail', () => [])
  function setTail(crumbs: Crumb[]) {
    crumbTail.value = crumbs
  }
  return { setTail }
}

export function useAdminNavOffers() {
  const { data } = useFetch<{ preview_features_offered?: boolean; features?: string[] } | null>('/api/v1/me/capabilities', {
    key: 'me-capabilities',
    default: () => null,
  })
  return computed(() => ({
    previewFeatures: data.value?.preview_features_offered === true,
    assignments: data.value?.features?.includes('ai-budget') === true,
    agentCost: data.value?.features?.includes('agent-cost') === true,
  }))
}
