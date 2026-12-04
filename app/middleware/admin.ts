// why(rbac): navigation gate only; server endpoints enforce their own RBAC
import { isAdminRole } from '#shared/auth/roles'
import { loadingErrorPage } from '../utils/error-page-load'

export default defineNuxtRouteMiddleware(async () => {
  if (loadingErrorPage()) return
  const { session, ensure } = useSession()
  if (!session.value) {
    try {
      await ensure()
    } catch {
      // why(security): fail closed: with no session the admin check below redirects home
    }
  }
  if (!isAdminRole(session.value?.role)) {
    return navigateTo('/')
  }
})
