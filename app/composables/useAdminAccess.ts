import { computed } from 'vue'
import { isAdminRole, isOrgWideRole, isPlatformAdmin, roleLabel } from '#shared/auth/roles'

export function useAdminAccess() {
  const { session } = useSession()

  const role = computed(() => session.value?.role ?? '')
  const regionId = computed(() => session.value?.regionId ?? '')
  const displayName = computed(() => session.value?.displayName ?? '')

  const isAdmin = computed(() => isAdminRole(role.value))
  const isOrgWide = computed(() => isOrgWideRole(role.value))
  const isPlatform = computed(() => isPlatformAdmin(role.value))
  const roleDisplay = computed(() => roleLabel(role.value))

  return { role, regionId, displayName, isAdmin, isOrgWide, isPlatform, roleDisplay }
}
