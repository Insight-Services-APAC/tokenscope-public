export function signInRefusalDetail(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null
  const e = err as { statusCode?: number; statusMessage?: string; data?: { type?: string; detail?: string } }
  if (e.statusCode === 403 && e.data?.type === 'https://tokenscope.example.com/errors/excluded-identity') {
    return e.data.detail ?? e.statusMessage ?? 'This account cannot be used with TokenScope.'
  }
  if (e.statusCode === 409 && e.data?.type === 'https://tokenscope.example.com/errors/identity-collision') {
    return e.data.detail ?? e.statusMessage ?? 'Another account already holds this email address. Ask an admin to resolve the duplicate.'
  }
  if (e.statusCode === 503 && e.data?.type === 'https://tokenscope.example.com/errors/directory-unavailable') {
    return e.data.detail ?? "TokenScope couldn't confirm your account with the directory. Try again in a few minutes."
  }
  return null
}
