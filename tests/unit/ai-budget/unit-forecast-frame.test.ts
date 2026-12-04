import { describe, it, expect } from 'vitest'
import { throughInFrame } from '../../../server/ai-budget/unit-forecast'

const days = (from: string, to: string): string[] => {
  const out: string[] = []
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10))
  return out
}

describe('throughInFrame', () => {
  it('runs from the frame start through the last contiguous day', () => {
    expect(throughInFrame([...days('2026-09-01', '2026-11-19')], '2026-10-01', '2026-11-28')).toBe('2026-11-19')
  })

  it('a hole at the frame start, with coverage before it, is a gap: nothing in the frame is settled', () => {
    expect(throughInFrame([...days('2026-09-01', '2026-09-30'), ...days('2026-10-05', '2026-11-17')], '2026-10-01', '2026-11-28')).toBeNull()
  })

  it('coverage that began inside the frame runs from its first day', () => {
    expect(throughInFrame(days('2026-10-10', '2026-11-20'), '2026-10-01', '2026-11-28')).toBe('2026-11-20')
  })

  it('stops at a gap inside the frame', () => {
    expect(throughInFrame([...days('2026-12-01', '2027-01-01'), ...days('2027-01-03', '2027-01-05')], '2026-12-01', '2027-01-06')).toBe('2027-01-01')
  })
})
