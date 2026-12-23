// why(rbac): navigation gate only; the FinOps endpoints read the grant themselves on every request
import { loadingErrorPage } from '../utils/error-page-load'

export default defineNuxtRouteMiddleware(async () => {
  if (loadingErrorPage()) return
  const { session, ensure } = useSession()
  if (!session.value) {
    try {
      await ensure()
    } catch {
      // why(security): fail closed: with no session the FinOps check below redirects home
    }
  }
  if (session.value?.finops !== true) {
    return navigateTo('/')
  }
})
