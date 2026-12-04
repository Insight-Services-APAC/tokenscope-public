import { describe, it, expect } from 'vitest'
import {
  decidePlacement,
  type PlacementConfig,
  type PlacementEvidence,
  type RegionRuleSet,
} from '../../../server/reconciliation/region-derivation'
import {
  PLACEMENT_PRECEDENCE,
  PLACEMENT_STALE_AFTER_HOURS,
  placementReadIsStale,
} from '../../../shared/placement/precedence'
import type { PlacementStep } from '../../../shared/placement/placement-check'

const R_RULE = '9a1e0000-0000-4000-8000-0000000000a1'
const R_LEADER = '9a1e0000-0000-4000-8000-0000000000a2'
const R_OWNER = '9a1e0000-0000-4000-8000-0000000000a3'
const R_UNIT_RULE = '9a1e0000-0000-4000-8000-0000000000a4'
const U_OWNER = '9a1e0000-0000-4000-8000-0000000000b3'
const U_RULE = '9a1e0000-0000-4000-8000-0000000000b4'

const evidence: PlacementEvidence = {
  attributes: { companyName: 'Acme', country: null, officeLocation: null, state: null, department: null },
  chain: [{ oid: 'owner', name: null, email: null }, { oid: 'leader', name: null, email: null }],
  walkEnd: 'top-of-chart',
}

function config(has: { unitRule: boolean; owner: boolean; leader: boolean; regionRule: boolean }): PlacementConfig {
  const rules: RegionRuleSet = { exact: new Map(), prefix: [] }
  if (has.unitRule) rules.exact.set('companyName', new Map([['acme', { regionId: R_UNIT_RULE, orgUnitId: U_RULE }]]))
  else if (has.regionRule) rules.exact.set('companyName', new Map([['acme', { regionId: R_RULE, orgUnitId: null }]]))
  return {
    rules,
    unitOwnerMap: new Map(has.owner ? [['owner', [{ orgUnitId: U_OWNER, regionId: R_OWNER }]]] : []),
    leaderMap: new Map(has.leader ? [['leader', R_LEADER]] : []),
    maxHops: 12,
  }
}

describe('the placement order shown to admins is the order the resolver applies', () => {
  it('peels one signal at a time and the winner follows the listed order', () => {
    const all = { unitRule: true, owner: true, leader: true, regionRule: true }
    const winners: Array<PlacementStep | null> = [
      decidePlacement(evidence, config(all)).step,
      decidePlacement(evidence, config({ ...all, unitRule: false })).step,
      decidePlacement(evidence, config({ unitRule: false, owner: false, leader: true, regionRule: true })).step,
      decidePlacement(evidence, config({ unitRule: false, owner: false, leader: false, regionRule: true })).step,
      decidePlacement(evidence, config({ unitRule: false, owner: false, leader: false, regionRule: false })).step,
    ]
    expect(winners.slice(0, 4)).toEqual(PLACEMENT_PRECEDENCE.map((p) => p.step))
    expect(winners[4]).toBeNull()
  })

  it('lists each step once', () => {
    const steps = PLACEMENT_PRECEDENCE.map((p) => p.step)
    expect(new Set(steps).size).toBe(steps.length)
  })
})

describe('placementReadIsStale', () => {
  const now = '2026-11-25T10:00:00.000Z'
  it('is stale with no read at all', () => expect(placementReadIsStale(null, now)).toBe(true))
  it('is fresh just inside the window and stale just past it', () => {
    const edge = Date.parse(now) - PLACEMENT_STALE_AFTER_HOURS * 3_600_000
    expect(placementReadIsStale(new Date(edge).toISOString(), now)).toBe(false)
    expect(placementReadIsStale(new Date(edge - 1000).toISOString(), now)).toBe(true)
  })
  it('treats an unreadable date as stale', () => expect(placementReadIsStale('not a date', now)).toBe(true))
})
