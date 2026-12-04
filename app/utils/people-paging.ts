export const PEOPLE_PAGE_SIZE = 50

export function showMoreLabel(remaining: number): string {
  const n = remaining > 0 ? Math.min(PEOPLE_PAGE_SIZE, Math.floor(remaining)) : PEOPLE_PAGE_SIZE
  return `Show ${n.toLocaleString('en-US')} more`
}
