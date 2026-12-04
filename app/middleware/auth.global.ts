import { loadingErrorPage } from '../utils/error-page-load'

export default defineNuxtRouteMiddleware(async (to) => {
  if (to.path === '/login' || to.path === '/mail/stop' || to.path.startsWith('/api/')) return
  if (loadingErrorPage()) return
  const { session, ensure } = useSession()
  if (!session.value) {
    try {
      await ensure()
    } catch {
      // why(security): fail closed: with no session the redirect below sends the user to /login
    }
  }
  if (!session.value?.authenticated) {
    return navigateTo(`/login?next=${encodeURIComponent(to.fullPath)}`)
  }
})
