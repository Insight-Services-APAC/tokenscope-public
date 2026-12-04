import {
  OVER_SOFT_CAP_GROUPS,
  type OverSoftCap,
  type OverSoftCapGroup,
  type PeoplePageMeta,
} from '#shared/reports/types'

export type OverSoftCapFixture = Omit<OverSoftCap, 'overCount' | 'overUsd' | 'maxUnallocatedUsd' | 'groups'>

export function withServerFigures(f: OverSoftCapFixture): OverSoftCap {
  const groups = Object.fromEntries(
    OVER_SOFT_CAP_GROUPS.map((g) => {
      const rows = f.over.filter((r) => r.group === g)
      const totalUsd = rows.reduce((a, r) => a + r.unallocatedUsd, 0)
      const meta: PeoplePageMeta = { total: rows.length, totalUsd, matched: rows.length, restUsd: 0, nextCursor: null }
      return [g, meta]
    }),
  ) as Record<OverSoftCapGroup, PeoplePageMeta>
  return {
    ...f,
    overCount: f.over.length,
    overUsd: f.over.reduce((a, r) => a + r.unallocatedUsd, 0),
    maxUnallocatedUsd: f.over.reduce((m, r) => Math.max(m, r.unallocatedUsd), 0),
    groups,
  }
}
