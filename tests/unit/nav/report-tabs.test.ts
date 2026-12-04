// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { reportTabsFor } from '../../../shared/nav/report-tabs'
import { effectiveReportGrants } from '../../../shared/auth/report-visibility'

const tabs = (o: {
  role: 'developer' | 'manager' | 'admin' | 'platform-admin'
  owns?: boolean
  permissions?: ('operational' | 'finance')[]
  switchOn?: boolean
  holding?: boolean
}) =>
  reportTabsFor({
    grants: effectiveReportGrants({
      role: o.role,
      ownsCostCentre: o.owns ?? false,
      permissions: o.permissions ?? [],
    }),
    ownsCostCentre: o.owns ?? false,
    platformAdmin: o.role === 'platform-admin',
    aiBudgetSwitchOn: o.switchOn ?? false,
    inHoldingRegion: o.holding ?? false,
  })

describe('reportTabsFor', () => {
  it('a developer in a real region has their own region tab and nothing else', () => {
    expect(tabs({ role: 'developer' })).toEqual(['region'])
  })

  it('a developer with no region has no tab, so the menu has no entry', () => {
    expect(tabs({ role: 'developer', holding: true })).toEqual([])
  })

  it('a Business Unit owner with no region still has the Business Unit tab', () => {
    expect(tabs({ role: 'developer', owns: true, holding: true })).toEqual(['cost-centre'])
  })

  it('an operational grant gives the whole-company region tab even with no home region', () => {
    expect(tabs({ role: 'developer', permissions: ['operational'], holding: true })).toEqual([
      'region',
      'cost-centre',
    ])
  })

  it('the AI budget tab follows the switch', () => {
    expect(tabs({ role: 'platform-admin', switchOn: false })).toEqual(['region', 'cost-centre', 'finance'])
    expect(tabs({ role: 'platform-admin', switchOn: true })).toEqual([
      'ai-budget',
      'region',
      'cost-centre',
      'finance',
    ])
  })

  it('a region admin always has at least one tab, which is why the menu needs no query for them', () => {
    for (const role of ['manager', 'admin'] as const) {
      expect(tabs({ role }).length, role).toBeGreaterThan(0)
    }
  })
})
