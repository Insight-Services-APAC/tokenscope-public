const ORIGIN = 'https://return-path.invalid'

export function safeReturnPath(next: unknown): string | null {
  if (typeof next !== 'string' || next === '') return null
  if (!next.startsWith('/') || next.startsWith('//')) return null
  if (next.includes('\\')) return null
  for (let i = 0; i < next.length; i++) {
    const code = next.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return null
  }
  let url: URL
  try {
    url = new URL(next, ORIGIN)
  } catch {
    return null
  }
  if (url.origin !== ORIGIN) return null
  if (url.pathname === '/login' || url.pathname.startsWith('/login/')) return null
  if (url.pathname.startsWith('/auth/')) return null
  const path = url.pathname + url.search + url.hash
  if (path.startsWith('//') || path.includes('\\')) return null
  return path
}

export function isPageToReturnTo(path: string | null): path is string {
  return path !== null && path !== '/'
}

export function withBrowserHash(path: string | null, hash: string): string | null {
  if (path === null || path.includes('#')) return path
  if (!/^#[A-Za-z0-9_-]{1,64}$/.test(hash)) return path
  return safeReturnPath(path + hash)
}

export function entraLoginHref(returnPath: string | null): string {
  return isPageToReturnTo(returnPath)
    ? `/auth/entra/login?callbackRedirectUrl=${encodeURIComponent(returnPath)}`
    : '/auth/entra/login'
}
