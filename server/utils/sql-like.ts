export const LIKE_ESCAPE = '\\'

export function escapeLikeLiteral(s: string): string {
  return s.replace(/([%_\\])/g, `${LIKE_ESCAPE}$1`)
}
