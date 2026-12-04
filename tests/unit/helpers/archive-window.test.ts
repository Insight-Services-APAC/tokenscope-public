import { describe, it, expect } from 'vitest'
import { archiveWindow } from '../../integration/helpers/archive-window'

const DAY_MS = 86_400_000
const HOT_DAYS = 30
const BACKFILL_DAYS = 90

function everyDay(): Date[] {
  const out: Date[] = []
  for (let t = Date.UTC(2026, 0, 1); t <= Date.UTC(2029, 11, 31); t += DAY_MS) {
    out.push(new Date(t))
  }
  return out
}

describe('archiveWindow — classification holds on any date', () => {
  const days = everyDay()

  it('always puts HOT comfortably inside the hot window', () => {
    for (const now of days) {
      const w = archiveWindow(now)
      const ageDays = (now.getTime() - new Date(w.hot).getTime()) / DAY_MS
      expect(ageDays, `hot age on ${now.toISOString().slice(0, 10)}`).toBeLessThan(HOT_DAYS)
      expect(ageDays).toBeGreaterThanOrEqual(0)
    }
  })

  it('always puts the WHOLE cold month outside the hot window', () => {
    for (const now of days) {
      const w = archiveWindow(now)
      const monthEndAge = (now.getTime() - new Date(`${w.coldMonthEnd}T00:00:00.000Z`).getTime()) / DAY_MS
      expect(monthEndAge, `cold month end age on ${now.toISOString().slice(0, 10)}`).toBeGreaterThan(HOT_DAYS)
    }
  })

  it('always keeps COLD inside the rollup backfill window', () => {
    for (const now of days) {
      const w = archiveWindow(now)
      const ageDays = (now.getTime() - new Date(w.cold).getTime()) / DAY_MS
      expect(ageDays, `cold age on ${now.toISOString().slice(0, 10)}`).toBeLessThan(BACKFILL_DAYS)
      expect(ageDays).toBeGreaterThan(HOT_DAYS)
    }
  })

  it('always lands COLD and HOT in different months', () => {
    for (const now of days) {
      const w = archiveWindow(now)
      expect(w.coldMonthStart, `months on ${now.toISOString().slice(0, 10)}`).not.toBe(w.hotMonthStart)
    }
  })

  it('derives the partition name and bounds from the cold date itself', () => {
    const w = archiveWindow(new Date('2026-07-31T00:00:00.000Z'))
    expect(w.cold.slice(0, 7)).toBe('2026-05')
    expect(w.coldPartition).toBe('attribution_record_2026_05')
    expect(w.coldMonthStart).toBe('2026-05-01')
    expect(w.coldMonthEnd).toBe('2026-06-01')
  })

  it('rolls the exclusive upper bound across a year boundary', () => {
    const w = archiveWindow(new Date('2027-03-10T00:00:00.000Z'))
    expect(w.coldMonthStart).toBe('2026-12-01')
    expect(w.coldMonthEnd).toBe('2027-01-01')
  })
})
