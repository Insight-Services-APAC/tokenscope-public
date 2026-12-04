import { describe, it, expect } from 'vitest'
import {
  ActivityExportQuery,
  ActivityFilterQuery,
  ActivityListQuery,
  isRealUtcDay,
} from '../../../shared/schemas/activity'

const IMPOSSIBLE = [
  '0000-01-01',
  '0000-12-31',
  '2026-02-31', // never exists
  '2026-02-29', // 2026 is not a leap year
  '2026-04-31', // 30-day month
  '2026-13-01', // month out of range
  '2026-00-10', // month zero
  '2026-01-00', // day zero
  '2026-01-32',
]

const REAL = ['0001-01-01', '2024-02-29', '2026-02-28', '2026-01-01', '2026-12-31', '9999-12-31']

describe('isRealUtcDay', () => {
  it.each(IMPOSSIBLE)('rejects %s', (day) => {
    expect(isRealUtcDay(day)).toBe(false)
  })

  it.each(REAL)('accepts %s', (day) => {
    expect(isRealUtcDay(day)).toBe(true)
  })
})

describe('ActivityFilterQuery day bounds', () => {
  it.each(IMPOSSIBLE)('rejects an impossible `from` (%s) rather than passing it to ::date', (day) => {
    expect(ActivityFilterQuery.safeParse({ from: day }).success).toBe(false)
  })

  it.each(IMPOSSIBLE)('rejects an impossible `to` (%s)', (day) => {
    expect(ActivityFilterQuery.safeParse({ to: day }).success).toBe(false)
  })

  it('still accepts a real range, and both bounds survive parsing', () => {
    const parsed = ActivityFilterQuery.parse({ from: '2024-02-29', to: '2026-02-28' })
    expect(parsed.from).toBe('2024-02-29')
    expect(parsed.to).toBe('2026-02-28')
  })

  it('still rejects a malformed shape', () => {
    expect(ActivityFilterQuery.safeParse({ from: '2026-2-3' }).success).toBe(false)
    expect(ActivityFilterQuery.safeParse({ from: 'yesterday' }).success).toBe(false)
  })

  it('leaves the bounds optional', () => {
    expect(ActivityFilterQuery.parse({}).from).toBeUndefined()
  })

  it('applies to the list and the export queries alike', () => {
    expect(ActivityListQuery.safeParse({ from: '2026-02-31' }).success).toBe(false)
    expect(ActivityExportQuery.safeParse({ to: '2026-02-31' }).success).toBe(false)
  })
})
