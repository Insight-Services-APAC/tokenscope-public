import { describe, it, expect } from 'vitest'
import { mergeBranches } from '../../../server/usage/activity-list'

type Row = Parameters<typeof mergeBranches>[0][number]
const row = (kind: string, id: string, day: string, rank: number) => ({ kind, id, sort_day: day, sort_rank: rank }) as unknown as Row

describe('mergeBranches with Microsoft sessions', () => {
  const sessions = [row('session', 's1', '2026-03-12', 1), row('session', 's2', '2026-03-10', 1)]
  const days = [row('provider-day', 'd1', '2026-03-12', 0)]
  const m365 = [row('m365-session', 'm1', '2026-03-12', 2), row('m365-session', 'm2', '2026-03-09', 2)]

  it('orders by day, then Microsoft, conversation, provider day', () => {
    expect(mergeBranches(sessions, days, 10, m365).map((r) => r.id)).toEqual(['m1', 's1', 'd1', 's2', 'm2'])
  })
  it('cuts at n', () => {
    expect(mergeBranches(sessions, days, 3, m365).map((r) => r.id)).toEqual(['m1', 's1', 'd1'])
  })
  it('without Microsoft rows is what it always was', () => {
    expect(mergeBranches(sessions, days, 10).map((r) => r.id)).toEqual(['s1', 'd1', 's2'])
  })
})
