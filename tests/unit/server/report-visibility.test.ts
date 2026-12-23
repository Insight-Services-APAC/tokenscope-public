// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  REPORT_ACCESS_PERMISSION_DESCRIPTIONS,
  REPORT_ACCESS_PERMISSIONS,
  REPORT_VISIBILITY_PERSONAS,
  WHO_SEES_WHAT_BASELINE,
  WHO_SEES_WHAT_ELEVATED,
  baselineGrants,
  effectiveReportGrants,
  isReportAccessPermission,
  type ReportAccessPermission,
  type ReportScopeGrants,
} from '../../../shared/auth/report-visibility'
import { ReportAccessGrantBody } from '../../../shared/schemas/report-access'
import { ROLES, type Role } from '../../../shared/auth/roles'

describe('what an Admin reads before giving report access', () => {
  it('says that finance and FinOps access open the Microsoft 365 page with its lists of names, and operational does not', () => {
    for (const p of ['finance', 'finops'] as const) expect(REPORT_ACCESS_PERMISSION_DESCRIPTIONS[p]).toMatch(/Microsoft 365 page, with its lists of people by name/)
    expect(REPORT_ACCESS_PERMISSION_DESCRIPTIONS.operational).not.toMatch(/Microsoft/)
  })
})

describe('baselineGrants — pinned to WHO_SEES_WHAT_BASELINE (5 personas)', () => {
  it('the persona set is exactly these five — a silent shrink must FAIL, not vanish', () => {
    expect(REPORT_VISIBILITY_PERSONAS.map((p) => p.key).sort()).toEqual([
      'admin',
      'cost-centre-owner',
      'developer',
      'manager',
      'platform-admin',
    ])
  })

  for (const persona of REPORT_VISIBILITY_PERSONAS) {
    it(`${persona.key} matches the baseline table`, () => {
      const got = baselineGrants(persona.role, persona.ownsCostCentre)
      expect(got).toEqual(WHO_SEES_WHAT_BASELINE[persona.key])
    })
  }
})

describe('baselineGrants — byte-identical to the retired standard grants for non-elevated roles', () => {
  it('developer (no ownership): no across, no finance, no cost-centre', () => {
    expect(baselineGrants('developer', false)).toEqual({
      across: false,
      regional: 'own-region',
      costCentre: false,
      finance: false,
      finops: false,
      teammate: false,
      project: 'membership',
    } satisfies ReportScopeGrants)
  })

  it('manager: own-region + owned-or-subtree, unconditionally', () => {
    expect(baselineGrants('manager', false)).toEqual({
      across: false,
      regional: 'own-region',
      costCentre: 'owned-or-subtree',
      finance: false,
      finops: false,
      teammate: 'people-scope',
      project: 'member-in-scope',
    } satisfies ReportScopeGrants)
  })

  it('admin (region admin): reads every region, never the finance pack or FinOps', () => {
    expect(baselineGrants('admin', false)).toEqual({
      across: true,
      regional: 'all-regions',
      costCentre: 'all',
      finance: false,
      finops: false,
      teammate: 'people-scope',
      project: 'region-wide',
    } satisfies ReportScopeGrants)
  })

  it('cost-centre-owner (developer + active ownership): same elevation as manager', () => {
    expect(baselineGrants('developer', true)).toEqual({
      across: false,
      regional: 'own-region',
      costCentre: 'owned-or-subtree',
      finance: false,
      finops: false,
      teammate: 'people-scope',
      project: 'member-in-scope',
    } satisfies ReportScopeGrants)
  })

  it('platform-admin: full company access AT BASELINE, no grant required (PO decision 2026-08-13)', () => {
    const full = {
      across: true,
      regional: 'all-regions',
      costCentre: 'all',
      finance: true,
      finops: true,
      teammate: 'people-scope',
      project: 'region-wide',
    } satisfies ReportScopeGrants
    expect(baselineGrants('platform-admin', false)).toEqual(full)
    expect(baselineGrants('platform-admin', false)).toEqual(full)
  })

  it('platform-admin: ownership does not change the full-access floor (it is already maximal)', () => {
    expect(baselineGrants('platform-admin', true)).toEqual(baselineGrants('platform-admin', false))
    expect(baselineGrants('platform-admin', true)).toEqual(baselineGrants('platform-admin', false))
  })
})

describe('effectiveReportGrants — pinned to WHO_SEES_WHAT_ELEVATED (every permission, 5 personas)', () => {
  for (const persona of REPORT_VISIBILITY_PERSONAS) {
    it(`${persona.key} matches the elevated table`, () => {
      const got = effectiveReportGrants({
        role: persona.role,
        ownsCostCentre: persona.ownsCostCentre,
        permissions: REPORT_ACCESS_PERMISSIONS,
      })
      expect(got).toEqual(WHO_SEES_WHAT_ELEVATED[persona.key])
    })
  }

  it('every persona lands on the SAME full grant object when every permission is held', () => {
    const values = REPORT_VISIBILITY_PERSONAS.map((p) => WHO_SEES_WHAT_ELEVATED[p.key])
    for (const v of values) expect(v).toEqual(values[0])
  })
})

describe('effectiveReportGrants — single-permission overlays for developer (no ownership)', () => {
  it("operational-only ⇒ across + all-regions + all BUs, finance stays false", () => {
    const g = effectiveReportGrants({ role: 'developer', ownsCostCentre: false, permissions: ['operational'] })
    expect(g.across).toBe(true)
    expect(g.regional).toBe('all-regions')
    expect(g.costCentre).toBe('all')
    expect(g.finance).toBe(false)
    expect(g.finops).toBe(false)
  })

  it("finance-only ⇒ finance true, but regional stays 'own-region', costCentre false, teammate false", () => {
    const g = effectiveReportGrants({ role: 'developer', ownsCostCentre: false, permissions: ['finance'] })
    expect(g.finance).toBe(true)
    expect(g.finops).toBe(false)
    expect(g.across).toBe(false)
    expect(g.regional).toBe('own-region')
    expect(g.costCentre).toBe(false)
    expect(g.teammate).toBe(false)
  })

  it('operational and finance together never open FinOps', () => {
    const g = effectiveReportGrants({ role: 'developer', ownsCostCentre: false, permissions: ['operational', 'finance'] })
    expect(g).toEqual({ ...WHO_SEES_WHAT_ELEVATED.developer, finops: false })
  })

  it('finops alone ⇒ everything operational and finance open, plus FinOps', () => {
    const g = effectiveReportGrants({ role: 'developer', ownsCostCentre: false, permissions: ['finops'] })
    expect(g).toEqual(WHO_SEES_WHAT_ELEVATED.developer)
  })

  it('no permissions ⇒ exactly the baseline', () => {
    expect(effectiveReportGrants({ role: 'developer', ownsCostCentre: false, permissions: [] })).toEqual(
      baselineGrants('developer', false),
    )
  })
})

const REGIONAL_RANK: Record<string, number> = { false: 0, 'own-region': 1, 'all-regions': 2 }
const COST_CENTRE_RANK: Record<string, number> = { false: 0, 'owned-or-subtree': 1, all: 2 }
const TEAMMATE_RANK: Record<string, number> = { false: 0, 'people-scope': 1 }
const PROJECT_RANK: Record<string, number> = { false: 0, membership: 1, 'member-in-scope': 2, 'region-wide': 3 }

function isValidGrants(g: ReportScopeGrants): boolean {
  return (
    typeof g.across === 'boolean' &&
    String(g.regional) in REGIONAL_RANK &&
    String(g.costCentre) in COST_CENTRE_RANK &&
    typeof g.finance === 'boolean' &&
    typeof g.finops === 'boolean' &&
    String(g.teammate) in TEAMMATE_RANK &&
    String(g.project) in PROJECT_RANK
  )
}

function widensOrEqual(a: ReportScopeGrants, b: ReportScopeGrants): boolean {
  return (
    (a.across ? b.across : true) &&
    REGIONAL_RANK[String(b.regional)]! >= REGIONAL_RANK[String(a.regional)]! &&
    COST_CENTRE_RANK[String(b.costCentre)]! >= COST_CENTRE_RANK[String(a.costCentre)]! &&
    (a.finance ? b.finance : true) &&
    (a.finops ? b.finops : true) &&
    TEAMMATE_RANK[String(b.teammate)]! >= TEAMMATE_RANK[String(a.teammate)]! &&
    PROJECT_RANK[String(b.project)]! >= PROJECT_RANK[String(a.project)]!
  )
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

describe('effectiveReportGrants — totality + monotonicity over role × ownership × permission-subset', () => {
  for (const role of ROLES) {
    for (const ownsCostCentre of [true, false]) {
      const baseline = effectiveReportGrants({ role, ownsCostCentre, permissions: [] })
      for (const permissions of PERMISSION_SUBSETS) {
        it(`${role} × owns=${ownsCostCentre} × [${permissions.join(',')}] is a valid, non-narrowing grant`, () => {
          const g = effectiveReportGrants({ role, ownsCostCentre, permissions })
          expect(isValidGrants(g), `${JSON.stringify(g)} is not a valid ReportScopeGrants`).toBe(true)
          expect(
            widensOrEqual(baseline, g),
            `adding permissions ${JSON.stringify(permissions)} narrowed a field vs the baseline`,
          ).toBe(true)
        })
      }
      it(`${role} × owns=${ownsCostCentre}: finops alone, and every permission, are ≥ each permission alone`, () => {
        const all = effectiveReportGrants({ role, ownsCostCentre, permissions: REPORT_ACCESS_PERMISSIONS })
        const finopsOnly = effectiveReportGrants({ role, ownsCostCentre, permissions: ['finops'] })
        for (const permission of REPORT_ACCESS_PERMISSIONS) {
          const alone = effectiveReportGrants({ role, ownsCostCentre, permissions: [permission] })
          expect(widensOrEqual(alone, all)).toBe(true)
          expect(widensOrEqual(alone, finopsOnly)).toBe(true)
        }
      })
    }
  }
})

describe('sg-M7 zombie finance role', () => {
  it("the enum member 'finance' is benign (developer-tier baseline: no across, no finance) and still elevatable", () => {
    const base = baselineGrants('finance' as Role, false)
    expect(base.across).toBe(false)
    expect(base.finance).toBe(false)
    expect(base.regional).toBe('own-region')

    const elevated = effectiveReportGrants({ role: 'finance' as Role, ownsCostCentre: false, permissions: REPORT_ACCESS_PERMISSIONS })
    expect(elevated).toEqual(WHO_SEES_WHAT_ELEVATED.developer)
  })
})

describe('fail-closed on an unrecognised role', () => {
  it('an unknown role collapses to developer-tier baseline grants (never throws, never permissive)', () => {
    const garbage = baselineGrants('made-up-role' as Role, false)
    expect(garbage).toEqual(baselineGrants('developer', false))
    expect(garbage.across).toBe(false)
    expect(garbage.finance).toBe(false)
    expect(garbage.finops).toBe(false)
  })
})

describe('ReportAccessGrantBody.permission — runtime and TYPE agree on the literals', () => {
  it('accepts every REPORT_ACCESS_PERMISSIONS literal', () => {
    for (const v of REPORT_ACCESS_PERMISSIONS) {
      const parsed = ReportAccessGrantBody.parse({
        teammate_id: '9a1e0000-0000-4000-8000-000000000001',
        permission: v,
      })
      expect(parsed.permission).toBe(v)
    }
  })

  it('rejects a value outside the known literals, naming the field — the retired deny included', () => {
    for (const permission of ['revoke-finance', 'revoke-all']) {
      const r = ReportAccessGrantBody.safeParse({
        teammate_id: '9a1e0000-0000-4000-8000-000000000001',
        permission,
      })
      expect(r.success).toBe(false)
      expect(r.error!.issues.some((i) => i.path.join('.') === 'permission')).toBe(true)
    }
  })

  it('the INFERRED type is the literal union, not `string`', () => {
    const fromType: ReportAccessGrantBody['permission'] = 'finance'
    const backToUnion: ReportAccessPermission = fromType
    expect(backToUnion).toBe('finance')
  })
})

describe('isReportAccessPermission', () => {
  it('accepts exactly the known literals', () => {
    for (const p of REPORT_ACCESS_PERMISSIONS) expect(isReportAccessPermission(p)).toBe(true)
    expect(isReportAccessPermission('bogus')).toBe(false)
    expect(isReportAccessPermission('')).toBe(false)
  })
})

describe('the permission CHECK, from migration 0129 to the current one, pinned to REPORT_ACCESS_PERMISSIONS', () => {
  const migration = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../drizzle/migrations/0129_report_access_grant.sql'),
    'utf8',
  )

  it('0129 created the CHECK with the two literals of its day', () => {
    const m = migration.match(/permission\s+text\s+NOT NULL\s+CHECK \(permission IN \(([^)]*)\)\)/i)
    expect(m, 'permission CHECK not found in 0129').toBeTruthy()
    const literals = m![1]!.split(',').map((s) => s.trim().replace(/^'|'$/g, ''))
    expect(literals).toEqual(['operational', 'finance'])
    for (const lit of literals) expect(isReportAccessPermission(lit)).toBe(true)
  })

  it('mig 0158 REPLACES the CHECK with the two literals of its day, after deleting revoke-all rows', () => {
    const m0158 = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../drizzle/migrations/0158_report_access_drop_revoke.sql'),
      'utf8',
    )
    const del = m0158.search(/DELETE FROM report_access_grant WHERE permission = 'revoke-all'/)
    const drop = m0158.search(/DROP CONSTRAINT report_access_grant_permission_check/i)
    expect(del, 'revoke-all rows must be deleted before the CHECK narrows').toBeGreaterThanOrEqual(0)
    expect(drop).toBeGreaterThan(del)

    const m = m0158.match(
      /ADD CONSTRAINT report_access_grant_permission_check\s+CHECK \(permission IN \(([^)]*)\)\)/i,
    )
    expect(m, 'replacement permission CHECK not found in 0158').toBeTruthy()
    const literals = m![1]!.split(',').map((s) => s.trim().replace(/^'|'$/g, ''))
    expect(literals).toEqual(['operational', 'finance'])
  })

  it('mig 0268 widens the CHECK to exactly REPORT_ACCESS_PERMISSIONS before it inserts a finops grant', () => {
    const m0268 = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../drizzle/migrations/0268_finops_report_grant.sql'),
      'utf8',
    )
    const m = m0268.match(
      /ADD CONSTRAINT report_access_grant_permission_check\s+CHECK \(permission IN \(([^)]*)\)\)/i,
    )
    expect(m, 'replacement permission CHECK not found in 0268').toBeTruthy()
    const literals = m![1]!.split(',').map((s) => s.trim().replace(/^'|'$/g, ''))
    expect(literals).toEqual([...REPORT_ACCESS_PERMISSIONS])
    expect(m0268.indexOf('INSERT INTO report_access_grant')).toBeGreaterThan(m!.index!)
  })

  it('the revoke-shape CHECK requires the actor in the revoked arm (an actorless revocation is unrepresentable)', () => {
    expect(migration).toMatch(/CONSTRAINT report_access_grant_revoke_shape CHECK/i)
    expect(migration).toMatch(
      /\(revoked_at IS NULL AND revoked_by IS NULL\)\s*OR \(revoked_at IS NOT NULL AND revoked_by IS NOT NULL\)/,
    )
  })

  it('the migration DROPs report_visibility_setting in the same change', () => {
    expect(migration).toMatch(/DROP TABLE report_visibility_setting;/)
  })
})
