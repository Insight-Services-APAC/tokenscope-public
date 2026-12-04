export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(s: string | undefined | null): s is string {
  return typeof s === 'string' && UUID_RE.test(s)
}
