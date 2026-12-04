export const PEOPLE_KIND_FILTERS = ['all', 'signed-in', 'not-signed-in'] as const

export type PeopleKindFilter = (typeof PEOPLE_KIND_FILTERS)[number]

export function isPeopleKindFilter(v: unknown): v is PeopleKindFilter {
  return typeof v === 'string' && (PEOPLE_KIND_FILTERS as readonly string[]).includes(v)
}

export function peopleKindLabel(usesTokenscope: boolean): string {
  return usesTokenscope ? 'Uses TokenScope' : 'Has not signed in'
}

export const PEOPLE_KIND_OPTIONS: ReadonlyArray<{ key: PeopleKindFilter; label: string }> = [
  { key: 'all', label: 'Everyone' },
  { key: 'signed-in', label: 'Uses TokenScope' },
  { key: 'not-signed-in', label: 'Has not signed in' },
]
