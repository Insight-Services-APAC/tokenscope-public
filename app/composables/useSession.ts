import type { MeResponse } from '#shared/schemas/auth'
import { JIT_ERROR_COOKIE, jitErrorFromSetCookie } from '~/utils/jit-error-cookie'

export function useSession() {
  const session = useState<MeResponse | null>('ts:session', () => null)

  async function refresh() {
    if (import.meta.server) {
      const jitError = useCookie<string | null>(JIT_ERROR_COOKIE, { maxAge: 120, sameSite: 'lax', path: '/', secure: !import.meta.dev })
      let refused: string | null = null
      const fetcher = useRequestFetch()
      session.value = await fetcher<MeResponse>('/api/v1/auth/me', {
        onResponse({ response }) {
          refused = jitErrorFromSetCookie(response.headers)
        },
      })
      if (refused !== null) jitError.value = refused
      return session.value
    }
    session.value = await $fetch<MeResponse>('/api/v1/auth/me')
    return session.value
  }

  async function ensure() {
    if (!session.value) return refresh()
    return session.value
  }

  async function devLogin(persona: string) {
    await $fetch('/api/v1/auth/dev-login', {
      method: 'POST',
      body: { persona },
    })
    return refresh()
  }

  async function logout() {
    try {
      await $fetch('/api/v1/auth/logout', { method: 'POST' })
    } catch (err) {
      console.warn('[logout] sidecar clear failed; continuing to provider logout', err)
    }
    session.value = null
    // why(security): full browser navigation, not router.push, so the OIDC module can clear its cookie on sign-out
    if (import.meta.client) {
      window.location.href = '/auth/entra/logout'
    }
  }

  async function stopImpersonating() {
    const result = await $fetch<{ ok: boolean; landing: string }>(
      '/api/v1/auth/stop-impersonating',
      { method: 'POST' },
    )
    await refresh()
    return result
  }

  return { session, refresh, ensure, devLogin, logout, stopImpersonating }
}
