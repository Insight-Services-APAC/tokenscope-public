import { describe, expect, it, vi, beforeEach } from 'vitest'

import { loadReaderFigures } from '../../../server/alerts/mail/figures'
import { loadMyProjectCards } from '../../../server/usage/my-project-cards'

const getMyUsage = vi.fn()
vi.mock('../../../server/utils/me-queries', () => ({ getMyUsage: (...a: unknown[]) => getMyUsage(...a) }))
vi.mock('../../../server/usage/rollup-gate', () => ({ resolveRollupGate: vi.fn(async () => null) }))
vi.mock('../../../server/usage/my-project-cards', () => ({ loadMyProjectCards: vi.fn(async () => ({ projects: [] })) }))

const usage = (onProjects: string, noProject: string, untagged: string) => ({
  total_cost_usd: onProjects,
  unallocated: { total_cost_usd: noProject, untagged_cost_usd: untagged },
})
const tx = { execute: vi.fn(async () => []) } as never

describe('reader figures for a summary mail', () => {
  beforeEach(() => getMyUsage.mockReset())

  it('totals dollars on projects plus dollars on no project, in both months', async () => {
    getMyUsage.mockResolvedValueOnce(usage('0.00', '50.00', '50.00')).mockResolvedValueOnce(usage('10.00', '30.00', '30.00'))
    const f = await loadReaderFigures(tx, '9a1e0000-0000-4000-8000-000000000001', new Date('2026-11-19T10:00:00Z'))
    expect(f.spendUsd).toBe(50)
    expect(f.untaggedUsd).toBe(50)
    expect(f.lastMonthUsd).toBe(40)
  })

  it('reads settled-day windows only: this month through the start of today, last month through the same day number', async () => {
    getMyUsage.mockResolvedValue(usage('1.00', '0.00', '0.00'))
    await loadReaderFigures(tx, '9a1e0000-0000-4000-8000-000000000001', new Date('2026-11-19T10:00:00Z'))
    expect((getMyUsage.mock.calls[0]![2] as Date).toISOString()).toBe('2026-11-19T00:00:00.000Z')
    expect((getMyUsage.mock.calls[1]![2] as Date).toISOString()).toBe('2026-10-18T23:59:59.999Z')
  })

  it('on the 1st nothing has settled, so there is nothing to total or compare', async () => {
    const f = await loadReaderFigures(tx, '9a1e0000-0000-4000-8000-000000000001', new Date('2026-12-01T10:00:00Z'))
    expect(getMyUsage).not.toHaveBeenCalled()
    expect(f.spendUsd).toBe(0)
    expect(f.lastMonthUsd).toBeNull()
  })

  it('marks a managed project whose total leaves out unpriced usage, so its line says "at least"', async () => {
    getMyUsage.mockResolvedValue(usage('1.00', '0.00', '0.00'))
    const card = { id: 'p1', code: 'A', display_name: 'A', ended: false, mtd_cost_usd: '30.08', allocation_usd: '100.00', projected_exhaustion_date: null }
    vi.mocked(loadMyProjectCards).mockResolvedValue({ projects: [{ ...card, lower_bound: true }, { ...card, id: 'p2', code: 'B' }] } as never)
    const managing = { execute: vi.fn(async () => [{ id: 'p1' }, { id: 'p2' }]) } as never
    const f = await loadReaderFigures(managing, '9a1e0000-0000-4000-8000-000000000001', new Date('2026-11-19T10:00:00Z'))
    expect(f.projects.map((p) => p.incomplete)).toEqual(['some usage has no price yet', null])
  })
})
