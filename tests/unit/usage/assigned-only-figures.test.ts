import { describe, it, expect } from 'vitest'
import { buildMeHeadline } from '../../../server/utils/me-lens'
import { buildMeHeroTiles, type MeHeroTilesInput } from '../../../server/usage/me-usage-window'
import { assignedOnlySql } from '../../../server/usage/assigned-only'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

const NOW = new Date('2026-06-10T12:00:00Z')

const headline = (assignedUsageUsd?: string) =>
  buildMeHeadline({} as never, {
    teammateId: '9a1e0000-0000-4000-8000-000000000001',
    lane: 'usage',
    attributedUsageUsd: '450.00',
    baseAllowanceUsd: '100.00',
    allocationUsd: '300.00',
    quotaUsd: '400.00',
    ...(assignedUsageUsd !== undefined ? { assignedUsageUsd } : {}),
    now: NOW,
  })

describe('buildMeHeadline: usage on assigned projects is in the figure and outside the quota', () => {
  it('with none, the quota measures the headline and carries no extra key', async () => {
    const h = await headline()
    expect(h.mtd_usd).toBe('450.00')
    expect(h.quota).toEqual({
      total_usd: '400.00',
      base_allowance_usd: '100.00',
      allocation_usd: '300.00',
      projection: { state: 'exhausted', over_usd: '50.00' },
    })
    expect((await headline('0.00')).quota).toEqual(h.quota)
  })

  it('with some, the headline keeps it and the quota is measured on the rest', async () => {
    const h = await headline('300.00')
    expect(h.mtd_usd).toBe('450.00')
    expect(h.run_rate.projected_month_end_usd).toBe('1350.00')
    expect(h.quota!.projection).toEqual({ state: 'projected', date: '2026-06-27' })
    expect(h.quota!.counted).toEqual({
      usd: '150.00',
      assigned_usd: '300.00',
      run_rate: {
        projected_month_end_usd: '450.00',
        days_elapsed: 10,
        days_in_month: 30,
        method: 'linear-mtd',
        is_projection: true,
      },
    })
    expect(h.quota!.total_usd).toBe('400.00')
  })

  it('never counts below zero', async () => {
    const h = await headline('999.00')
    expect(h.quota!.counted!.usd).toBe('0.00')
    expect(h.quota!.projection).toEqual({ state: 'no-spend' })
  })
})

describe('buildMeHeadline: the quota is a Claude limit with the ai-budget preview on (issue 849)', () => {
  const claude = (usd: string, assigned?: string, attributed = '450.00') =>
    buildMeHeadline({} as never, {
      teammateId: '9a1e0000-0000-4000-8000-000000000001',
      lane: 'usage',
      attributedUsageUsd: attributed,
      quotaUsageUsd: usd,
      ...(assigned !== undefined ? { quotaAssignedUsd: assigned } : {}),
      baseAllowanceUsd: '100.00',
      allocationUsd: '300.00',
      quotaUsd: '400.00',
      assignedUsageUsd: '200.00',
      now: NOW,
    })

  it('spend on other tools never moves it, and the basis says Claude', async () => {
    const h = await claude('300.00')
    expect(h.mtd_usd).toBe('450.00')
    expect(h.quota!.basis).toBe('claude')
    expect(h.quota!.projection).toEqual({ state: 'projected', date: '2026-06-14' })
    expect(h.quota!.counted).toMatchObject({ usd: '300.00', assigned_usd: '0.00' })
    expect(h.quota!.counted!.run_rate.projected_month_end_usd).toBe('900.00')
    expect((await claude('500.00')).quota!.projection).toEqual({ state: 'exhausted', over_usd: '100.00' })
  })

  it('subtracts only Claude\'s own assigned usage, never another tool\'s', async () => {
    const h = await claude('500.00', '60.00')
    expect(h.quota!.counted!.usd).toBe('440.00')
    expect(h.quota!.counted!.assigned_usd).toBe('60.00')
    expect(h.quota!.projection).toEqual({ state: 'exhausted', over_usd: '40.00' })
  })

  it('with the preview off the quota is exactly as before: no basis, no counted when nothing is assigned', async () => {
    const h = await headline()
    expect(h.quota!.basis).toBeUndefined()
    expect('counted' in h.quota!).toBe(false)
  })
})

describe('buildMeHeroTiles: the budgeted tile', () => {
  const input = (over: Partial<MeHeroTilesInput> = {}): MeHeroTilesInput => ({
    lane: 'usage',
    window: {
      from: '2026-06-01',
      to: '2026-06-30',
      is_month: true,
      month: '2026-06',
      days_elapsed: 10,
      days_in_month: 30,
      spark_partial: true,
    },
    current: { days: [], totalUsd: 450, tokens: 0, activeDays: 0, frontierDay: null },
    previous: null,
    budgetedUsd: 100,
    noBudgetUsd: 20,
    untaggedUsd: 30,
    prevBudgetedUsd: null,
    sparkAxis: [],
    budgetedByDay: new Map(),
    quotaBasis: 'window-month',
    ...over,
  })
  const budgeted = (i: MeHeroTilesInput) => buildMeHeroTiles(i).find((t) => t.key === 'budgeted')!

  it('names the assigned amount as its own operand', () => {
    const t = budgeted(input({ assignedUsd: 300 }))
    expect(t.assigned_usd).toBe('300.00')
    expect(t.no_budget_usd).toBe('20.00')
    expect(t.value_usd).toBe('100.00')
  })

  it('sends no key when there is none', () => {
    expect('assigned_usd' in budgeted(input())).toBe(false)
    expect('assigned_usd' in budgeted(input({ assignedUsd: 0 }))).toBe(false)
  })
})

describe('assignedOnlySql: the one definition', () => {
  const text = new PgDialect().sqlToQuery(
    assignedOnlySql('9a1e0000-0000-4000-8000-000000000001', sql`p.id`),
  ).sql

  it('needs both halves: never a member, and named by an assignment for that project', () => {
    expect(text).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM project_assignment/)
    expect(text).toMatch(/AND EXISTS \(\s*SELECT 1\s+FROM usage_assignment_share/)
    expect(text).toContain('usage_assignment_member')
    expect(text).not.toMatch(/effective/)
  })

  it('does not read the preview switch: the rule holds for usage that stayed on a project', () => {
    expect(text).not.toMatch(/usage_placing|preview_feature_setting/)
  })
})
