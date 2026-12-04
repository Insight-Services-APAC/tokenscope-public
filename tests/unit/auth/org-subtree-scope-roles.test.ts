import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { managerScopePredicate, orgSubtreeScopePredicate } from '../../../server/auth/org-subtree-scope'
import { ROLES } from '../../../shared/auth/roles'

const dialect = new PgDialect()
const REGION = '9a1e0000-0000-4000-8000-000000000001'
const render = (role: string, effective: string | null) =>
  dialect.sqlToQuery(managerScopePredicate({ role, regionId: REGION }, effective, 'r.region_id', 's.id')).sql

describe('managerScopePredicate role coverage', () => {
  it('gives every current role a non-empty scope', () => {
    for (const role of ROLES) expect(render(role, REGION), role).not.toBe('FALSE')
  })

  it('keeps the region clamp for the roles that fall through to it', () => {
    for (const role of ['developer', 'finance', 'global-finops', 'platform-admin']) {
      expect(render(role, REGION), role).toContain('r.region_id = $')
      expect(render(role, null), role).toBe('TRUE')
    }
  })

  it('keeps the manager and admin arms', () => {
    expect(render('manager', REGION)).toContain('org_unit')
    expect(render('admin', REGION)).toContain('r.region_id = $')
  })

  it('denies a role it does not list', () => {
    expect(render('some-future-role', REGION)).toBe('FALSE')
    expect(render('some-future-role', null)).toBe('FALSE')
  })
})

describe('orgSubtreeScopePredicate role list', () => {
  it('names every current role, so one it does not name matches nothing', () => {
    const text = dialect.sqlToQuery(orgSubtreeScopePredicate('ou')).sql
    for (const role of ROLES) expect(text, role).toContain(`'${role}'`)
  })
})
