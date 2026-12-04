import { describe, it, expect } from 'vitest'
import { DEMO_PERSONAS, getPersona, ROLES } from '../../../shared/auth/roles'

describe('demo personas', () => {
  it('exposes exactly 5 personas matching the design spec', () => {
    const keys = DEMO_PERSONAS.map((p) => p.key).sort()
    expect(keys).toEqual(['admin', 'cc-owner', 'developer', 'finance', 'manager'])
  })

  it('every persona maps to a valid role', () => {
    for (const p of DEMO_PERSONAS) {
      expect(ROLES, `role ${p.role} not in ROLES enum`).toContain(p.role)
    }
  })

  it('each persona has the role-correct landing path', () => {
    expect(getPersona('developer')?.landing).toBe('/')
    expect(getPersona('manager')?.landing).toBe('/reporting?scope=region')
    expect(getPersona('admin')?.landing).toBe('/admin')
    expect(getPersona('finance')?.landing).toBe('/reporting?scope=finance')
    expect(getPersona('cc-owner')?.landing).toBe('/reporting?scope=cost-centre')
  })

  it('finance persona is a plain DEVELOPER — its reach comes from grants, not a role', () => {
    expect(getPersona('finance')?.role).toBe('developer')
    expect(getPersona('finance')?.landing).toBe('/reporting?scope=finance')
  })

  it('emails resolve to teammates seeded by drizzle/seed.ts', () => {
    const emails = DEMO_PERSONAS.map((p) => p.email)
    expect(emails).toContain('demo-priya.iyer@example.com')
    expect(emails).toContain('demo-anil.verma@example.com')
    expect(emails).toContain('demo-lena.park@example.com')
    expect(emails).toContain('demo-mara.holloway@example.com')
  })

  it('unknown persona key returns undefined', () => {
    expect(getPersona('martian')).toBeUndefined()
  })
})
