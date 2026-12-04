// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { settledArm, splitBounds, type RollupGate, type SplitBounds } from '../../../server/usage/rollup-gate'

const GATE: RollupGate = { settledThrough: '2026-05-14', todayUtc: '2026-05-15' }

function intervals(b: SplitBounds, endIso: string): Array<[string, string]> {
  const out: Array<[string, string]> = []
  if (b.rollupTo) {
    const after = new Date(Date.parse(`${b.rollupTo}T00:00:00.000Z`) + 86_400_000).toISOString()
    out.push([`${b.rollupFrom}T00:00:00.000Z`, after])
  }
  if (b.liveFrom < endIso) out.push([b.liveFrom, endIso])
  return out
}

describe('splitBounds', () => {
  it('current month clamped to mid-day: rollup stops yesterday, live starts today', () => {
    expect(
      splitBounds(GATE, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-15T12:00:00.000Z' }),
    ).toEqual({
      rollupFrom: '2026-05-01',
      rollupTo: '2026-05-14',
      liveFrom: '2026-05-15T00:00:00.000Z',
    })
  })

  it('COMPLETED month: the rollup arm stops at the window end, not at settledThrough', () => {
    const b = splitBounds(GATE, { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' })
    expect(b?.rollupTo).toBe('2026-04-30')
  })

  it('a window ending at a UTC midnight excludes that day, because endIso is exclusive', () => {
    const b = splitBounds(GATE, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-10T00:00:00.000Z' })
    expect(b?.rollupTo).toBe('2026-05-09')
  })

  it('a window starting in the FUTURE keeps the live arm at the window start', () => {
    const b = splitBounds(GATE, { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-06-30T00:00:00.000Z' })
    expect(b?.liveFrom).toBe('2026-06-01T00:00:00.000Z')
  })

  it('a window entirely inside today has NO rollup arm', () => {
    const b = splitBounds(GATE, { startIso: '2026-05-15T00:00:00.000Z', endIso: '2026-05-15T12:00:00.000Z' })
    expect(b?.rollupTo).toBeNull()
    expect(b?.liveFrom).toBe('2026-05-15T00:00:00.000Z')
  })

  it('the arms COVER THE WINDOW EXACTLY, across many shapes', () => {
    const shapes = [
      ['2026-05-01T00:00:00.000Z', '2026-05-15T12:00:00.000Z'],
      ['2026-04-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'],
      ['2026-05-14T00:00:00.000Z', '2026-05-15T12:00:00.000Z'],
      ['2026-05-15T00:00:00.000Z', '2026-05-15T23:00:00.000Z'],
      ['2026-03-01T00:00:00.000Z', '2026-03-02T00:00:00.000Z'],
      ['2026-05-15T08:00:00.000Z', '2026-05-15T12:00:00.000Z'],
      ['2026-06-01T00:00:00.000Z', '2026-06-30T00:00:00.000Z'],
    ] as const
    for (const [startIso, endIso] of shapes) {
      const b = splitBounds(GATE, { startIso, endIso })
      const why = `${startIso}..${endIso}`
      expect(b, `refused a supported shape: ${why}`).not.toBeNull()
      const arms = intervals(b!, endIso)
      arms.sort((x, y) => (x[0] < y[0] ? -1 : 1))
      expect(arms.length, `no coverage at all on ${why}`).toBeGreaterThan(0)
      expect(arms[0]![0], `coverage starts late/early on ${why}`).toBe(startIso)
      expect(arms[arms.length - 1]![1], `coverage ends late/early on ${why}`).toBe(endIso)
      for (let i = 1; i < arms.length; i++) {
        expect(arms[i - 1]![1], `gap or overlap on ${why}`).toBe(arms[i]![0])
      }
    }
  })

  describe('a stale day moved the boundary back (issue 751)', () => {
    const MOVED: RollupGate = { settledThrough: '2026-05-11', todayUtc: '2026-05-15' }

    it('the live arm starts the day after settledThrough, not at today', () => {
      expect(
        splitBounds(MOVED, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-15T12:00:00.000Z' }),
      ).toEqual({ rollupFrom: '2026-05-01', rollupTo: '2026-05-11', liveFrom: '2026-05-12T00:00:00.000Z' })
    })

    it('the arms still cover the window exactly', () => {
      const shapes = [
        ['2026-05-01T00:00:00.000Z', '2026-05-15T12:00:00.000Z'],
        ['2026-05-05T00:00:00.000Z', '2026-05-13T00:00:00.000Z'],
        ['2026-05-13T00:00:00.000Z', '2026-05-15T12:00:00.000Z'],
        ['2026-04-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'],
      ] as const
      for (const [startIso, endIso] of shapes) {
        const b = splitBounds(MOVED, { startIso, endIso })
        const why = `${startIso}..${endIso}`
        expect(b, `refused a supported shape: ${why}`).not.toBeNull()
        const arms = intervals(b!, endIso).sort((x, y) => (x[0] < y[0] ? -1 : 1))
        expect(arms[0]![0], `coverage starts late/early on ${why}`).toBe(startIso)
        expect(arms[arms.length - 1]![1], `coverage ends late/early on ${why}`).toBe(endIso)
        for (let i = 1; i < arms.length; i++) expect(arms[i - 1]![1], `gap or overlap on ${why}`).toBe(arms[i]![0])
      }
    })

    it('ALLOWS a mid-day end on a live day before today; REFUSES one before the live arm', () => {
      expect(
        splitBounds(MOVED, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-13T12:00:00.000Z' }),
      ).toEqual({ rollupFrom: '2026-05-01', rollupTo: '2026-05-11', liveFrom: '2026-05-12T00:00:00.000Z' })
      expect(
        splitBounds(MOVED, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-10T12:00:00.000Z' }),
      ).toBeNull()
    })
  })

  it('REFUSES a mid-day start that a whole-day arm would round outward', () => {
    expect(
      splitBounds(GATE, { startIso: '2026-05-01T08:00:00.000Z', endIso: '2026-05-15T12:00:00.000Z' }),
    ).toBeNull()
  })

  it('REFUSES a mid-day end on a PAST day, whose remainder nothing would cover', () => {
    expect(
      splitBounds(GATE, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-10T12:00:00.000Z' }),
    ).toBeNull()
  })

  it('ALLOWS a mid-day end on TODAY — the route’s own shape, covered by the live arm', () => {
    expect(
      splitBounds(GATE, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-15T12:00:00.000Z' }),
    ).not.toBeNull()
  })
})

describe('settledArm', () => {
  const text = (q: ReturnType<typeof settledArm>) => new PgDialect().sqlToQuery(sql`${q} SELECT 2`).sql.replace(/\s+/g, ' ').trim()

  it('leaves the rollup arm out when nothing in the window is settled (the first UTC day of a month)', () => {
    const b = splitBounds(GATE, { startIso: '2026-05-15T00:00:00.000Z', endIso: '2026-05-15T12:00:00.000Z' })!
    expect(b.rollupTo).toBeNull()
    expect(text(settledArm(b, sql`SELECT 1`))).toBe('SELECT 2')
  })

  it('keeps the rollup arm, joined to the live arm, when settled days are in the window', () => {
    const b = splitBounds(GATE, { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-15T12:00:00.000Z' })!
    expect(text(settledArm(b, sql`SELECT 1`))).toBe('SELECT 1 UNION ALL SELECT 2')
  })
})
