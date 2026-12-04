export const JIT_ERROR_COOKIE = 'auth-jit-error'

// why(security): a sign-in refusal is set on the inner /auth/me response, which server rendering does not pass on, so its text is read here to be set on the page's own response
export function jitErrorFromSetCookie(headers: Pick<Headers, 'get'> & { getSetCookie?: () => string[] }): string | null {
  const all = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : (headers.get('set-cookie') ?? '').split(/,(?=\s*[^;=\s]+=)/)
  for (const c of all) {
    const m = /^\s*auth-jit-error=([^;]*)/.exec(c)
    if (!m || m[1] === '') continue
    try {
      return decodeURIComponent(m[1]!)
    } catch {
      return m[1]!
    }
  }
  return null
}
