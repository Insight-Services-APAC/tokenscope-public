// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  reportingNavEntry,
  withFinopsEntry,
  withReportingEntry,
  type NavLink,
} from '../../../shared/nav/reporting-entry'

const DEV: NavLink[] = [
  { to: '/', label: 'Home' },
  { to: '/projects', label: 'My projects' },
  { to: '/usage', label: 'My usage' },
]
const ADMIN: NavLink[] = [...DEV, { to: '/admin', label: 'Admin' }]

describe('reportingNavEntry', () => {
  it('renders nothing when the verdict says not visible', () => {
    expect(reportingNavEntry({ visible: false, scope: null })).toBeNull()
  })

  it('FAILS CLOSED on an absent verdict — loading, unauthenticated, or degraded', () => {
    expect(reportingNavEntry(undefined)).toBeNull()
    expect(reportingNavEntry(null)).toBeNull()
  })

  it('links to bare /reporting when there is no deep-link scope', () => {
    expect(reportingNavEntry({ visible: true, scope: null })).toEqual({
      to: '/reporting',
      label: 'Reporting',
    })
  })

  it('deep-links an owner to their P&L scope', () => {
    expect(reportingNavEntry({ visible: true, scope: 'cost-centre' })).toEqual({
      to: '/reporting?scope=cost-centre',
      label: 'Reporting',
    })
  })

  it('never invents a scope — a visible verdict with none stays bare', () => {
    const link = reportingNavEntry({ visible: true, scope: null })
    expect(link?.to).not.toContain('scope=')
  })
})

describe('withReportingEntry', () => {
  it('splices BEFORE Admin, which stays last', () => {
    const links = withReportingEntry(ADMIN, { visible: true, scope: null })
    expect(links.map((l) => l.to)).toEqual([
      '/',
      '/projects',
      '/usage',
      '/reporting',
      '/admin',
    ])
    expect(links.at(-1)?.to).toBe('/admin')
  })

  it('appends at the end when the role has no Admin entry', () => {
    const links = withReportingEntry(DEV, { visible: true, scope: 'cost-centre' })
    expect(links.map((l) => l.to)).toEqual([
      '/',
      '/projects',
      '/usage',
      '/reporting?scope=cost-centre',
    ])
  })

  it('returns the base links untouched when not visible', () => {
    expect(withReportingEntry(ADMIN, { visible: false, scope: null }).map((l) => l.to)).toEqual(
      ADMIN.map((l) => l.to),
    )
    expect(withReportingEntry(ADMIN, undefined).map((l) => l.to)).toEqual(ADMIN.map((l) => l.to))
  })

  it('does not mutate the caller’s base array', () => {
    const base = [...ADMIN]
    withReportingEntry(base, { visible: true, scope: null })
    expect(base).toHaveLength(ADMIN.length)
  })
})

describe('withFinopsEntry', () => {
  it('adds FinOps before Admin only on an explicit yes from the server', () => {
    expect(withFinopsEntry(ADMIN, true).map((l) => l.to)).toEqual(['/', '/projects', '/usage', '/finops', '/admin'])
    expect(withFinopsEntry(DEV, true).map((l) => l.to)).toEqual(['/', '/projects', '/usage', '/finops'])
  })

  it('FAILS CLOSED on false or an absent answer', () => {
    for (const verdict of [false, undefined, null]) {
      expect(withFinopsEntry(ADMIN, verdict as boolean | undefined).map((l) => l.to)).toEqual(ADMIN.map((l) => l.to))
    }
  })

  it('sits beside Reporting, with Admin last, for someone who holds both', () => {
    const links = withReportingEntry(withFinopsEntry(ADMIN, true), { visible: true, scope: null })
    expect(links.at(-1)?.to).toBe('/admin')
    expect(links.map((l) => l.to)).toEqual(expect.arrayContaining(['/finops', '/reporting']))
  })
})
