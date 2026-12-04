import { describe, it, expect } from 'vitest'
import { SeatSchema } from '../../../server/reconciliation/adapters/github-client'
import { classifySeat } from '../../../server/governance/unused-seats'
import { dedupeRosterSeats } from '../../../server/reconciliation/copilot-seat-roster'

describe('SeatSchema activity fields', () => {
  it('reads last_activity_at and created_at as ISO instants', () => {
    const s = SeatSchema.parse({
      assignee: { login: 'dev' },
      last_activity_at: '2026-11-01T10:00:00+10:00',
      created_at: '2026-01-02T00:00:00Z',
    })
    expect(s.last_activity_at).toBe('2026-11-01T00:00:00.000Z')
    expect(s.created_at).toBe('2026-01-02T00:00:00.000Z')
  })

  it('keeps the fields absent when GitHub omits them', () => {
    const s = SeatSchema.parse({ assignee: { login: 'dev' } })
    expect(s.last_activity_at).toBeUndefined()
    expect(s.created_at).toBeUndefined()
  })

  it('reads null as null and a malformed value as null without failing the seat', () => {
    const s = SeatSchema.parse({ assignee: { login: 'dev' }, last_activity_at: null, created_at: 'not a date' })
    expect(s.last_activity_at).toBeNull()
    expect(s.created_at).toBeNull()
  })

  it('still passes unknown fields through', () => {
    const s = SeatSchema.parse({ assignee: { login: 'dev' }, last_activity_editor: 'vscode' }) as Record<string, unknown>
    expect(s.last_activity_editor).toBe('vscode')
  })
})

describe('classifySeat: the 30-day rule', () => {
  const now = new Date('2026-11-25T00:00:00.000Z')
  const daysAgo = (n: number, extraMs = 0) => new Date(now.getTime() - n * 86_400_000 - extraMs)

  it('activity exactly 30 days ago is still active; one millisecond older is unused', () => {
    expect(classifySeat({ lastActivityAt: daysAgo(30), createdAt: null }, now, 30)).toBe('active')
    expect(classifySeat({ lastActivityAt: daysAgo(30, 1), createdAt: null }, now, 30)).toBe('unused')
  })

  it('recent activity wins over an old creation date', () => {
    expect(classifySeat({ lastActivityAt: daysAgo(2), createdAt: daysAgo(400) }, now, 30)).toBe('active')
  })

  it('no activity: unused only when created more than 30 days ago', () => {
    expect(classifySeat({ lastActivityAt: null, createdAt: daysAgo(31) }, now, 30)).toBe('unused')
    expect(classifySeat({ lastActivityAt: null, createdAt: daysAgo(30) }, now, 30)).toBe('active')
    expect(classifySeat({ lastActivityAt: null, createdAt: daysAgo(3) }, now, 30)).toBe('active')
  })

  it('neither date: age unknown, never unused', () => {
    expect(classifySeat({ lastActivityAt: null, createdAt: null }, now, 30)).toBe('age-unknown')
  })
})

describe('dedupeRosterSeats', () => {
  it('merges a login seated twice: later activity, earlier creation, case-insensitive', () => {
    const out = dedupeRosterSeats([
      { login: 'Dev', licenseOrg: 'a', teammateId: null, lastActivityAt: '2026-11-01T00:00:00.000Z', createdAt: '2026-03-01T00:00:00.000Z' },
      { login: 'dev', licenseOrg: 'b', teammateId: 'x', lastActivityAt: '2026-11-10T00:00:00.000Z', createdAt: '2026-02-01T00:00:00.000Z' },
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ lastActivityAt: '2026-11-10T00:00:00.000Z', createdAt: '2026-02-01T00:00:00.000Z', teammateId: 'x' })
  })
})
