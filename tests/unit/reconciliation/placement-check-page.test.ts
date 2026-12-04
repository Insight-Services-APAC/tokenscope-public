import { describe, it, expect } from 'vitest'
import {
  buildPlacementCheckPage,
  decodePlacementCursor,
  encodePlacementCursor,
  placementListKey,
  placementViewFromQuery,
  type PlacementCheckHead,
} from '../../../server/reconciliation/placement-check-page'
import { MANAGER_GROUPS_SHOWN, type PlacementCheckRow, type PlacementVerdict } from '../../../shared/placement/placement-check'
import { DEFAULT_PLACEMENT_FILTERS, MANAGER_GROUP_NAMES } from '../../../shared/placement/placement-check-filter'

const HEAD: PlacementCheckHead = { cycle: null, remaining: 0, failedThisCycle: 0, evidenceAge: { oldest: null, newest: null } }
const R1 = '9a1e0000-0000-4000-8000-0000000000a1'
const R2 = '9a1e0000-0000-4000-8000-0000000000e1'
const U1 = '9a1e0000-0000-4000-8000-0000000000c1'
const id = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`

function row(n: number, verdict: PlacementVerdict, spend: number, over: Partial<PlacementCheckRow> = {}): PlacementCheckRow {
  return {
    teammateId: id(n),
    name: `Person ${n}`,
    email: `p${String(n).padStart(4, '0')}@example.com`,
    current: { regionId: R1, regionName: 'APAC', orgUnitId: null, orgUnitName: null, onHolding: true },
    derived: { regionId: R1, regionName: 'APAC', orgUnitId: U1, orgUnitName: 'Core', onHolding: false, step: 'chain-unit' },
    verdict,
    manual: false,
    provenance: null,
    spend30d: spend,
    gatheredAt: '2026-10-21T00:00:00Z',
    why: {
      rule: null,
      owner: null,
      leader: null,
      ambiguousOwners: [],
      chain: [{ oid: `oid-${n}`, name: `Person ${n}`, email: null }],
      walkEnd: 'top-of-chart',
    },
    seen: { regionId: R1, orgUnitId: null, provenance: null },
    ...over,
  }
}

const view = (q: Record<string, unknown>) => {
  const v = placementViewFromQuery(q)
  if (!v) throw new Error('bad view')
  return v
}

function walk(everyone: PlacementCheckRow[], q: Record<string, unknown>): PlacementCheckRow[] {
  let page = buildPlacementCheckPage(HEAD, everyone, view(q))
  const out = [...page.rows]
  while (page.people.nextCursor) {
    page = buildPlacementCheckPage(HEAD, everyone, view({ ...q, limit: 50, after: page.people.nextCursor }))
    expect(page.rows.length).toBeLessThanOrEqual(50)
    out.push(...page.rows)
  }
  return out
}

describe('placement check page', () => {
  it('sends the top 25 by spend and states the whole list', () => {
    const everyone = Array.from({ length: 120 }, (_, i) => row(i + 1, 'place', i + 1))
    const page = buildPlacementCheckPage(HEAD, everyone, view({}))
    expect(page.rows).toHaveLength(25)
    expect(page.rows[0]!.spend30d).toBe(120)
    expect(page.people.total).toBe(120)
    expect(page.people.matched).toBe(120)
    expect(page.people.totalUsd).toBe((120 * 121) / 2)
    expect(page.people.restUsd).toBe((120 * 121) / 2 - (120 + 96) * 25 / 2)
    expect(page.people.nextCursor).not.toBeNull()
  })

  it('pages everyone exactly once, ties on spend included', () => {
    const everyone = Array.from({ length: 140 }, (_, i) => row(i + 1, 'move-unit', i % 7 === 0 ? 50 : 0))
    const seen = walk(everyone, {}).map((r) => r.teammateId)
    expect(seen).toHaveLength(140)
    expect(new Set(seen).size).toBe(140)
  })

  it('resumes after a cursor whose person has since left the list', () => {
    const everyone = Array.from({ length: 60 }, (_, i) => row(i + 1, 'place', 100 - i))
    const first = buildPlacementCheckPage(HEAD, everyone, view({}))
    const last = first.rows[24]!
    const without = everyone.filter((r) => r.teammateId !== last.teammateId)
    const next = buildPlacementCheckPage(HEAD, without, view({ limit: 50, after: first.people.nextCursor }))
    expect(next.rows[0]!.teammateId).toBe(everyone[25]!.teammateId)
    expect(next.people.checksum).not.toBe(first.people.checksum)
  })

  it('filters on the server, the menus and summary still over everyone', () => {
    const everyone = [
      row(1, 'ok', 5),
      row(2, 'move-region', 9, { derived: { regionId: R2, regionName: 'EMEA', orgUnitId: null, orgUnitName: null, onHolding: true, step: 'chain-region' } }),
      row(3, 'place', 7),
    ]
    const notOk = buildPlacementCheckPage(HEAD, everyone, view({}))
    expect(notOk.rows.map((r) => r.teammateId)).toEqual([id(2), id(3)])
    expect(notOk.summary.find((s) => s.verdict === 'ok')!.count).toBe(1)

    const emea = buildPlacementCheckPage(HEAD, everyone, view({ verdict: 'all', derived: R2 }))
    expect(emea.rows.map((r) => r.teammateId)).toEqual([id(2)])
    expect(emea.options.derivedRegions.map((o) => o.name)).toEqual(['APAC', 'EMEA'])
    expect(emea.unknownFilters).toEqual([])

    const nobody = buildPlacementCheckPage(HEAD, everyone, view({ derivedUnit: '9a1e0000-0000-4000-8000-00000000dead' }))
    expect(nobody.rows).toEqual([])
    expect(nobody.unknownFilters).toEqual(['derivedUnit'])
  })

  it('a search matches name or email, keeps the order, and does not foot', () => {
    const everyone = [row(1, 'place', 3), row(2, 'place', 9, { name: 'Ada Lovelace' }), row(3, 'place', 1, { email: 'ada@example.com' })]
    const page = buildPlacementCheckPage(HEAD, everyone, view({ q: '  ADA ' }))
    expect(page.rows.map((r) => r.teammateId)).toEqual([id(2), id(3)])
    expect(page.people.matched).toBe(2)
    expect(page.people.total).toBe(3)
    expect(page.people.restUsd).toBeNull()
  })

  it('refuses a cursor it did not write and caps the page size', () => {
    expect(placementViewFromQuery({ after: 'not-a-cursor' })).toBeNull()
    expect(placementViewFromQuery({ after: Buffer.from('["1.5","a@b",""]').toString('base64url') })).toBeNull()
    const c = { usd: '12.500000', email: 'a@example.com', id: id(1), list: placementListKey(DEFAULT_PLACEMENT_FILTERS, null) }
    expect(decodePlacementCursor(encodePlacementCursor(c))).toEqual(c)
    const after = encodePlacementCursor(c)
    expect(placementViewFromQuery({ after })).not.toBeNull()
    expect(placementViewFromQuery({ after, verdict: 'all' })).toBeNull()
    expect(placementViewFromQuery({ after, q: 'ada' })).toBeNull()
    expect(view({ limit: 500 }).limit).toBe(50)
  })

  it('names the largest manager groups only, each with its top people', () => {
    const everyone: PlacementCheckRow[] = []
    let n = 0
    for (let m = 0; m < 30; m++) {
      for (let k = 0; k < (m === 0 ? 15 : 1); k++) {
        n++
        everyone.push(
          row(n, 'needs-owner', n, {
            why: { ...row(n, 'needs-owner', n).why, chain: [{ oid: `oid-${n}`, name: null, email: null }, { oid: `mgr-${m}`, name: `Manager ${m}`, email: null }] },
          }),
        )
      }
    }
    const page = buildPlacementCheckPage(HEAD, everyone, view({}))
    expect(page.needsOwnerCount).toBe(44)
    expect(page.managerGroups).toHaveLength(MANAGER_GROUPS_SHOWN)
    expect(page.managerGroups[0]!.count).toBe(15)
    expect(page.managerGroups[0]!.people).toHaveLength(MANAGER_GROUP_NAMES)
    expect(page.moreManagers).toEqual({ groups: 5, people: 5 })
  })
})
