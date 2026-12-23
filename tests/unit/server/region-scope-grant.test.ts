// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  REPORT_ACCESS_PERMISSIONS,
  REPORT_VISIBILITY_PERSONAS,
  WHO_SEES_WHAT_REGION_BASELINE,
  WHO_SEES_WHAT_REGION_ELEVATED,
  regionScopeGrant,
  effectiveReportGrants,
  grantsToScopes,
  type ReportScopeGrants,
  type RegionScopeGrant,
  type ReportAccessPermission,
} from '../../../shared/auth/report-visibility'
import { REPORT_SCOPES, type ReportScope } from '../../../shared/reports/types'
import { ROLES, type Role } from '../../../shared/auth/roles'

function landingScope(g: ReportScopeGrants): ReportScope | null {
  const tabs: Record<ReportScope, boolean> = {
    'ai-budget': false,
    region: regionScopeGrant(g).tab,
    'cost-centre': g.costCentre !== false,
    finance: g.finance,
  }
  return REPORT_SCOPES.filter((s) => tabs[s])[0] ?? null
}

const PERMISSION_SUBSETS: ReportAccessPermission[][] = [
  [],
  ['operational'],
  ['finance'],
  ['finops'],
  ['operational', 'finance'],
  ['operational', 'finops'],
  ['finance', 'finops'],
  ['operational', 'finance', 'finops'],
]

const EVERY_CALLER = ROLES.flatMap((role: Role) =>
  [true, false].flatMap((ownsCostCentre) =>
    PERMISSION_SUBSETS.map((permissions) => ({ role, ownsCostCentre, permissions })),
  ),
)

describe('every (role × ownership × permission-subset) lands on exactly one scope — never zero', () => {
  for (const { role, ownsCostCentre, permissions } of EVERY_CALLER) {
    it(`${role} × owns=${ownsCostCentre} × [${permissions.join(',')}]`, () => {
      const g = effectiveReportGrants({ role, ownsCostCentre, permissions })
      const scope = landingScope(g)
      const label = `${role}/owns=${ownsCostCentre}/[${permissions.join(',')}]`

      expect(scope, `${label} has NO landing scope`).not.toBeNull()

      const granted = REPORT_SCOPES.filter((s) =>
        s === 'ai-budget'
          ? false
          : s === 'region'
            ? regionScopeGrant(g).tab
            : s === 'cost-centre'
              ? g.costCentre !== false
              : g.finance,
      )
      expect(granted).toContain(scope)
      expect(granted[0]).toBe(scope)
    })
  }
})

describe('the Region tab always resolves exactly one landing WIDTH', () => {
  for (const { role, ownsCostCentre, permissions } of EVERY_CALLER) {
    it(`${role} × owns=${ownsCostCentre} × [${permissions.join(',')}]`, () => {
      const rg = regionScopeGrant(effectiveReportGrants({ role, ownsCostCentre, permissions }), role)
      if (rg.tab) {
        expect(rg.landing).not.toBeNull()
        expect(['all-regions', 'own-region']).toContain(rg.landing)
        if (rg.landing === 'all-regions') expect(rg.allRegions).toBe(true)
        if (rg.landing === 'own-region') expect(rg.ownRegion).toBe(true)
      } else {
        expect(rg.landing).toBeNull()
        expect(rg.allRegions).toBe(false)
        expect(rg.ownRegion).toBe(false)
      }
    })
  }
})

describe('regionScopeGrant — pinned to the hand-written WHO_SEES_WHAT_REGION_BASELINE / _ELEVATED tables', () => {
  for (const persona of REPORT_VISIBILITY_PERSONAS) {
    it(`${persona.key} baseline matches the table`, () => {
      const got = regionScopeGrant(baselineOf(persona.role, persona.ownsCostCentre), persona.role)
      expect(got).toEqual(WHO_SEES_WHAT_REGION_BASELINE[persona.key])
    })

    it(`${persona.key} elevated (every permission) matches the table`, () => {
      const got = regionScopeGrant(
        effectiveReportGrants({
          role: persona.role,
          ownsCostCentre: persona.ownsCostCentre,
          permissions: REPORT_ACCESS_PERMISSIONS,
        }),
        persona.role,
      )
      expect(got).toEqual(WHO_SEES_WHAT_REGION_ELEVATED[persona.key])
    })
  }

  it('every cell in both tables names a landing — the §7 persona-matrix row', () => {
    for (const persona of REPORT_VISIBILITY_PERSONAS) {
      for (const table of [WHO_SEES_WHAT_REGION_BASELINE, WHO_SEES_WHAT_REGION_ELEVATED]) {
        const cell = table[persona.key]
        expect(cell.tab, `${persona.key} lost its Region tab`).toBe(true)
        expect(cell.landing, `${persona.key} has no landing`).not.toBeNull()
      }
    }
  })
})

describe('a region admin starts on their own region, whatever they hold', () => {
  for (const permissions of PERMISSION_SUBSETS) {
    it(`[${permissions.join(',')}] keeps every region on offer`, () => {
      const g = effectiveReportGrants({ role: 'admin', ownsCostCentre: false, permissions })
      expect(regionScopeGrant(g, 'admin')).toEqual({
        tab: true,
        allRegions: true,
        crossRegion: true,
        ownRegion: true,
        landing: 'own-region',
      })
    })
  }

  it('changes the landing only: the same grant without the role lands on all regions', () => {
    const g = effectiveReportGrants({ role: 'admin', ownsCostCentre: false, permissions: [] })
    expect(regionScopeGrant(g)).toEqual({ ...regionScopeGrant(g, 'admin'), landing: 'all-regions' })
    expect(regionScopeGrant(g, 'platform-admin').landing).toBe('all-regions')
  })
})

function baselineOf(role: Role, ownsCostCentre: boolean): ReportScopeGrants {
  return effectiveReportGrants({ role, ownsCostCentre, permissions: [] })
}

const SELECTOR_TABLE: Array<{
  name: string
  grants: Pick<ReportScopeGrants, 'across' | 'regional'>
  expected: RegionScopeGrant
}> = [
  {
    name: 'across:true → All regions + every region, lands on All regions',
    grants: { across: true, regional: 'all-regions' },
    expected: { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'all-regions' },
  },
  {
    name: "across:false, regional:'all-regions' → every region, no All, lands on own region",
    grants: { across: false, regional: 'all-regions' },
    expected: { tab: true, allRegions: false, crossRegion: true, ownRegion: true, landing: 'own-region' },
  },
  {
    name: "across:false, regional:'own-region' → no selector rendered, lands on own region",
    grants: { across: false, regional: 'own-region' },
    expected: { tab: true, allRegions: false, crossRegion: false, ownRegion: true, landing: 'own-region' },
  },
  {
    name: 'regional:false (and no across) → tab absent',
    grants: { across: false, regional: false },
    expected: { tab: false, allRegions: false, crossRegion: false, ownRegion: false, landing: null },
  },
  {
    name: "across:true, regional:'own-region' → All + own region only (unreachable today)",
    grants: { across: true, regional: 'own-region' },
    expected: { tab: true, allRegions: true, crossRegion: false, ownRegion: true, landing: 'all-regions' },
  },
  {
    name: 'across:true, regional:false → All regions only, no single region (unreachable today)',
    grants: { across: true, regional: false },
    expected: { tab: true, allRegions: true, crossRegion: false, ownRegion: false, landing: 'all-regions' },
  },
]

describe('§6 grant table — the selector options ARE the grant', () => {
  for (const row of SELECTOR_TABLE) {
    it(row.name, () => {
      const g: ReportScopeGrants = { ...row.grants, costCentre: false, finance: false, finops: false, teammate: false, project: 'membership' }
      expect(regionScopeGrant(g)).toEqual(row.expected)
    })
  }

  it('covers all 6 (across × regional) combinations — the mapping is TOTAL', () => {
    const seen = new Set(
      SELECTOR_TABLE.map((r) => `${r.grants.across}|${String(r.grants.regional)}`),
    )
    expect(seen.size).toBe(6)
  })

  it('no option is offered that the grant does not back', () => {
    for (const row of SELECTOR_TABLE) {
      const g: ReportScopeGrants = { ...row.grants, costCentre: false, finance: false, finops: false, teammate: false, project: 'membership' }
      const rg = regionScopeGrant(g)
      expect(rg.allRegions).toBe(g.across === true)
      expect(rg.crossRegion).toBe(g.regional === 'all-regions')
      if (g.regional === false) expect(rg.ownRegion).toBe(false)
    }
  })
})

describe('grantsToScopes — ONE Region line, never a retired Across one', () => {
  it('never names a scope that no longer exists', () => {
    for (const { role, ownsCostCentre, permissions } of EVERY_CALLER) {
      const scopes = grantsToScopes(effectiveReportGrants({ role, ownsCostCentre, permissions }))
      expect(scopes.join(' · ')).not.toMatch(/Across regions|Regional \(/)
      expect(scopes.filter((s) => s.startsWith('Region ')).length).toBe(1)
    }
  })

  it('names the WIDTHS the caller holds', () => {
    expect(
      grantsToScopes({
        across: true,
        regional: 'all-regions',
        costCentre: false,
        finance: false,
        finops: false,
        teammate: 'people-scope',
        project: 'region-wide',
      }),
    ).toContain('Region (all regions + every region)')
    expect(
      grantsToScopes({
        across: false,
        regional: 'all-regions',
        costCentre: false,
        finance: false,
        finops: false,
        teammate: 'people-scope',
        project: 'region-wide',
      }),
    ).toContain('Region (every region)')
    expect(
      grantsToScopes({
        across: false,
        regional: 'own-region',
        costCentre: false,
        finance: false,
        finops: false,
        teammate: false,
        project: 'membership',
      }),
    ).toContain('Region (own region)')
    expect(
      grantsToScopes({
        across: false,
        regional: false,
        costCentre: false,
        finance: false,
        finops: false,
        teammate: false,
        project: 'membership',
      }),
    ).not.toContain('Region (own region)')
  })
})
