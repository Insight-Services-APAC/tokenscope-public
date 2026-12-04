import { describe, it, expect } from 'vitest'
import { everyDay } from '../../../server/workers/provider-transform'

describe('everyDay', () => {
  it('lists both ends and everything between', () => {
    expect(everyDay('2026-02-27', '2026-03-02')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02'])
    expect(everyDay('2026-03-02', '2026-03-02')).toEqual(['2026-03-02'])
  })

  it('does not stop at a year: a two-year re-pull prunes its second year too', () => {
    const days = everyDay('2025-01-01', '2026-12-31')
    expect(days).toHaveLength(730)
    expect(days[0]).toBe('2025-01-01')
    expect(days[days.length - 1]).toBe('2026-12-31')
  })

  it('is empty for an inverted or unreadable range, so nothing is pruned on one', () => {
    expect(everyDay('2026-03-02', '2026-03-01')).toEqual([])
    expect(everyDay('not-a-day', '2026-03-01')).toEqual([])
  })
})
