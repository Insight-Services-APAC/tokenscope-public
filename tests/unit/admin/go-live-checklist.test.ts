import { describe, it, expect } from 'vitest'
import { goLiveChecklist, type GoLiveFacts } from '../../../shared/admin/go-live'

const NOW = '2026-12-04T06:00:00.000Z'
const HOUR_AGO = '2026-12-04T05:00:00.000Z'
const TWO_DAYS_AGO = '2026-12-02T06:00:00.000Z'

function facts(over: Partial<GoLiveFacts> = {}): GoLiveFacts {
  return {
    nowIso: NOW,
    regionId: '9a1e0000-0000-4000-8000-000000000001',
    platform: false,
    providers: [
      { provider: 'anthropic', label: 'Anthropic', lastGoodRead: HOUR_AGO, sourcesExpected: 1, sourcesPulled: 1, newestPull: HOUR_AGO },
    ],
    usageLastSeen: HOUR_AGO,
    businessUnits: 3,
    peopleWithoutUnit: 0,
    financeCodes: { inUse: false, missing: 0 },
    rateCardsInForce: 1,
    activeProjects: 4,
    activeProjectsWithoutBudget: 0,
    ...over,
  }
}

const byKey = (c: ReturnType<typeof goLiveChecklist>, key: string) => c.lines.find((l) => l.key === key)

describe('goLiveChecklist', () => {
  it('is all done on a healthy install, with no links to follow', () => {
    const c = goLiveChecklist(facts())
    expect(c.done).toBe(c.total)
    expect(c.lines.map((l) => l.key)).toEqual(['provider-anthropic', 'business-units', 'devices', 'rate-card', 'budgets'])
    expect(c.lines.every((l) => l.action === null)).toBe(true)
  })

  it('works for an empty install: nothing is done and every line says what to do', () => {
    const c = goLiveChecklist(facts({
      providers: [],
      usageLastSeen: null,
      businessUnits: 0,
      rateCardsInForce: 0,
      activeProjects: 0,
    }))
    expect(c.done).toBe(0)
    expect(c.lines.map((l) => l.label)).toEqual([
      'No AI provider is sending usage yet',
      'No Business Units yet',
      'No device has sent usage yet',
      'No rate card in force',
      'No active projects yet',
    ])
    expect(c.lines.every((l) => l.action != null)).toBe(true)
  })

  it('names a provider that is not pulling every source, and a stale one', () => {
    const partial = goLiveChecklist(facts({
      providers: [{ provider: 'github', label: 'GitHub Copilot', lastGoodRead: null, sourcesExpected: 2, sourcesPulled: 1, newestPull: HOUR_AGO }],
    }))
    expect(byKey(partial, 'provider-github')).toMatchObject({ done: false, label: 'GitHub Copilot: 1 of 2 sources pulled, the latest 1 h ago', action: { to: '/admin/reconciliation' } })
    const stale = goLiveChecklist(facts({
      providers: [{ provider: 'anthropic', label: 'Anthropic', lastGoodRead: TWO_DAYS_AGO, sourcesExpected: 1, sourcesPulled: 1, newestPull: TWO_DAYS_AGO }],
    }))
    expect(byKey(stale, 'provider-anthropic')?.done).toBe(false)
  })

  it('counts people with no Business Unit and sends a platform admin to placement', () => {
    const region = goLiveChecklist(facts({ peopleWithoutUnit: 1 }))
    expect(byKey(region, 'business-units')).toMatchObject({ done: false, label: '1 person has no Business Unit', action: { to: '/admin/regions/9a1e0000-0000-4000-8000-000000000001' } })
    const platform = goLiveChecklist(facts({ peopleWithoutUnit: 12, platform: true, regionId: null }))
    expect(byKey(platform, 'business-units')).toMatchObject({ label: '12 people have no Business Unit', action: { to: '/admin/org-setup' } })
  })

  it('shows finance codes only when the installation uses them', () => {
    expect(byKey(goLiveChecklist(facts()), 'finance-codes')).toBeUndefined()
    expect(byKey(goLiveChecklist(facts({ financeCodes: { inUse: true, missing: 2 } })), 'finance-codes')).toMatchObject({ done: false, label: '2 Business Units have no finance code' })
    expect(byKey(goLiveChecklist(facts({ financeCodes: { inUse: true, missing: 0 } })), 'finance-codes')?.done).toBe(true)
  })

  it('says how long devices have been quiet, and links to the projects with no budget', () => {
    const c = goLiveChecklist(facts({ usageLastSeen: TWO_DAYS_AGO, activeProjectsWithoutBudget: 3 }))
    expect(byKey(c, 'devices')).toMatchObject({ done: false, label: 'Last device usage 2 days ago', action: { to: '/admin/instances' } })
    expect(byKey(c, 'budgets')).toMatchObject({ done: false, label: '3 active projects have no budget', action: { to: '/admin/projects?status=active&budget=none' } })
  })

  it('opens every region for an Admin of all regions, and the own region for a region admin', () => {
    const platform = goLiveChecklist(facts({ platform: true, regionId: null, activeProjectsWithoutBudget: 2 }))
    expect(byKey(platform, 'budgets')!.action).toEqual({ label: 'Fix', to: '/admin/projects?status=active&budget=none&region=all' })
    const regional = goLiveChecklist(facts({ platform: false, activeProjectsWithoutBudget: 2 }))
    expect(byKey(regional, 'budgets')!.action).toEqual({ label: 'Fix', to: '/admin/projects?status=active&budget=none' })
  })
})
