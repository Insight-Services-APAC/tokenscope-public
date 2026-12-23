import { describe, it, expect } from 'vitest'
import {
  ROLES,
  RETIRED_ROLES,
  isRetiredRole,
  isAdminRole,
  isOrgWideRole,
  isReportingRole,
  SELECTABLE_ROLES,
  ROLE_LABELS,
  roleLabel,
  type Role,
} from '../../../shared/auth/roles'
import { canAssignRole, canModifyHolderOf } from '../../../server/auth/admin-guards'
import { baselineGrants } from '../../../shared/auth/report-visibility'

describe('retired roles hold no capability', () => {
  it('global-finops is retired', () => {
    expect(isRetiredRole('global-finops')).toBe(true)
    expect(RETIRED_ROLES).toContain('global-finops')
  })

  it('finops is not a role at all: nobody can hold, pick or assign it, and old audit rows still read well', () => {
    expect(ROLES).not.toContain('finops')
    expect(RETIRED_ROLES).not.toContain('finops')
    expect(SELECTABLE_ROLES).not.toContain('finops')
    for (const caller of ROLES) expect(canAssignRole(caller, 'finops' as string as Role)).toBe(false)
    expect(roleLabel('finops')).toBe('FinOps (retired)')
  })

  it.each([...RETIRED_ROLES])('%s stays in the enum for historical rows', (role) => {
    expect(ROLES).toContain(role)
    expect(ROLE_LABELS[role]).toMatch(/retired/i)
  })

  it.each([...RETIRED_ROLES])('%s is in NO capability set', (role) => {
    expect(isAdminRole(role)).toBe(false)
    expect(isOrgWideRole(role)).toBe(false)
    expect(isReportingRole(role)).toBe(false)
    expect(SELECTABLE_ROLES).not.toContain(role)
  })

  it.each([...RETIRED_ROLES])('nobody may assign %s — not even platform-admin', (role) => {
    for (const caller of ROLES) expect(canAssignRole(caller, role)).toBe(false)
  })

  it('nobody may assign Region admin (`admin`) — there is one admin role', () => {
    for (const caller of ROLES) expect(canAssignRole(caller, 'admin')).toBe(false)
    expect(SELECTABLE_ROLES).not.toContain('admin')
    expect(ROLE_LABELS.admin).toBe('Region admin (retired)')
    expect(isAdminRole('admin')).toBe(true)
  })

  it('platform-admin is still assignable BY platform-admin only — the retirement did not widen it', () => {
    expect(canAssignRole('platform-admin', 'platform-admin')).toBe(true)
    expect(canAssignRole('admin', 'platform-admin')).toBe(false)
    expect(canAssignRole('manager', 'platform-admin')).toBe(false)
  })

  it.each([...RETIRED_ROLES])(
    'platform-admin CAN still remediate a stray %s holder — the retirement must not strand its own cleanup',
    (role) => {
      expect(canModifyHolderOf('platform-admin', role)).toBe(true)
      expect(canAssignRole('platform-admin', role)).toBe(false)
      expect(canModifyHolderOf('admin', role)).toBe(false)
    },
  )

  it('canModifyHolderOf still protects a platform-admin target from a region admin', () => {
    expect(canModifyHolderOf('admin', 'platform-admin')).toBe(false)
    expect(canModifyHolderOf('platform-admin', 'platform-admin')).toBe(true)
    expect(canModifyHolderOf('admin', 'developer')).toBe(true)
  })

  it.each([...RETIRED_ROLES])('a stray %s holder sees the developer tier, not the whole company', (role) => {
    const grants = baselineGrants(role, false)
    expect(grants.across).toBe(false)
    expect(grants.finance).toBe(false)
    expect(grants.regional).not.toBe('all-regions')
    expect(grants.costCentre).not.toBe('all')
  })
})
