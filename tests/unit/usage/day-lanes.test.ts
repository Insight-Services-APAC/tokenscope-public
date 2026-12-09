import { describe, it, expect } from 'vitest'
import {
  activeMinutes,
  busiestStretch,
  clipToDay,
  dayLead,
  fmtActive,
  fmtMinute,
  NO_PROJECT_LABEL,
  packLanes,
  type DaySpanInput,
} from '../../../shared/usage/day-lanes'

const DAY = '2026-12-01'
const at = (hhmm: string, day = DAY) => `${day}T${hhmm}:00.000Z`
const span = (id: string, from: string, to: string, projectKey: string | null = null): DaySpanInput => ({
  id,
  firstAt: at(from),
  lastAt: at(to),
  projectKey,
})

describe('clipToDay', () => {
  it('measures minutes from UTC midnight', () => {
    expect(clipToDay(DAY, at('14:10'), at('15:40'))).toEqual({ startMin: 850, endMin: 940 })
  })

  it('clips a session that began the evening before to the start of the day', () => {
    expect(clipToDay(DAY, at('22:00', '2026-11-30'), at('01:30'))).toEqual({ startMin: 0, endMin: 90 })
  })

  it('clips a session that runs past midnight to the end of the day', () => {
    expect(clipToDay(DAY, at('23:00'), at('02:00', '2026-12-02'))).toEqual({ startMin: 1380, endMin: 1440 })
  })

  it('keeps a single-event session visible as one minute', () => {
    expect(clipToDay(DAY, at('10:00'), at('10:00'))).toEqual({ startMin: 600, endMin: 600 })
  })

  it('drops a session wholly outside the day and one with an unreadable time', () => {
    expect(clipToDay(DAY, at('10:00', '2026-11-30'), at('11:00', '2026-11-30'))).toBeNull()
    expect(clipToDay(DAY, 'not a time', at('11:00'))).toBeNull()
  })
})

describe('packLanes', () => {
  it('puts a later session into the first lane that has ended', () => {
    const lanes = packLanes(DAY, [
      span('a', '09:00', '12:00'),
      span('b', '10:00', '11:00'),
      span('c', '11:30', '13:00'),
      span('d', '14:00', '15:00'),
    ])
    expect(Object.fromEntries(lanes.map((l) => [l.id, l.lane]))).toEqual({ a: 0, b: 1, c: 1, d: 0 })
  })

  it('reuses a lane when one session ends exactly as the next starts', () => {
    const lanes = packLanes(DAY, [span('a', '09:00', '10:00'), span('b', '10:00', '11:00')])
    expect(lanes.map((l) => l.lane)).toEqual([0, 0])
  })

  it('is the same whatever order the sessions arrive in', () => {
    const s = [span('a', '09:00', '12:00'), span('b', '10:00', '11:00'), span('c', '11:30', '13:00')]
    expect(packLanes(DAY, [...s].reverse())).toEqual(packLanes(DAY, s))
  })

  it('gives each session room for its 15-minute marks, so two sessions in one window never share a lane', () => {
    const lanes = packLanes(DAY, [
      { ...span('a', '09:01', '09:01'), windows: [540] },
      { ...span('b', '09:05', '09:05'), windows: [540] },
    ])
    expect(lanes.map((l) => l.lane).sort()).toEqual([0, 1])
    const later = packLanes(DAY, [
      { ...span('a', '09:01', '09:01'), windows: [540] },
      { ...span('b', '09:15', '09:16'), windows: [555] },
    ])
    expect(later.map((l) => l.lane)).toEqual([0, 0])
  })

  it('carries the project key through and leaves out sessions that are off the day', () => {
    const lanes = packLanes(DAY, [span('a', '09:00', '10:00', 'ATLAS'), { id: 'x', firstAt: 'bad', lastAt: 'bad', projectKey: null }])
    expect(lanes).toHaveLength(1)
    expect(lanes[0]!.projectKey).toBe('ATLAS')
  })
})

const win = (...hhmm: string[]) => hhmm.map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)))
const work = (id: string, ...hhmm: string[]) => ({ id, windows: win(...hhmm) })

describe('busiestStretch', () => {
  it('is null when no session had usage', () => {
    expect(busiestStretch([])).toBeNull()
    expect(busiestStretch([{ id: 'idle', windows: [] }])).toBeNull()
  })

  it('counts sessions with usage in the same 15-minute window, not sessions that were merely open', () => {
    const s = busiestStretch([work('a', '09:00', '09:15'), work('b', '09:15'), { id: 'open-all-day', windows: [] }])!
    expect(s.peak).toBe(2)
    expect(s.sessionIds).toEqual(['a', 'b'])
  })

  it('gives a single window a length of 15 minutes, never zero', () => {
    const s = busiestStretch([work('a', '00:15'), work('b', '00:15')])!
    expect(fmtMinute(s.startMin)).toBe('00:15')
    expect(fmtMinute(s.endMin)).toBe('00:30')
  })

  it('runs the stretch over the consecutive windows at the peak', () => {
    const s = busiestStretch([work('a', '00:15', '00:30'), work('b', '00:15', '00:30'), work('c', '01:00')])!
    expect(s.peak).toBe(2)
    expect(fmtMinute(s.startMin)).toBe('00:15')
    expect(fmtMinute(s.endMin)).toBe('00:45')
  })

  it('stops the run where the count changes, and picks the earlier of two equal runs', () => {
    const s = busiestStretch([
      work('a', '08:00', '08:15', '08:30'),
      work('b', '08:00', '08:15', '18:00'),
      work('c', '18:00', '19:00'),
    ])!
    expect(s.peak).toBe(2)
    expect(fmtMinute(s.startMin)).toBe('08:00')
    expect(fmtMinute(s.endMin)).toBe('08:30')
  })

  it('ends the stretch where the sessions at the peak change, even when the count stays the same', () => {
    const s = busiestStretch([
      work('h1', '09:00'),
      work('h2', '09:00'),
      work('a1', '09:15'),
      work('a2', '09:15'),
    ])!
    expect(s.peak).toBe(2)
    expect(fmtMinute(s.endMin)).toBe('09:15')
    expect(s.sessionIds).toEqual(['h1', 'h2'])
  })

  it('reads a window at the end of the day as ending at 24:00 and counts a repeated window once', () => {
    const s = busiestStretch([work('a', '23:45', '23:45'), work('b', '23:45')])!
    expect(s.peak).toBe(2)
    expect(fmtMinute(s.endMin)).toBe('24:00')
  })
})

describe('activeMinutes and fmtActive', () => {
  it('sums the distinct windows with usage', () => {
    expect(activeMinutes(win('09:00', '09:15', '09:15', '10:00'))).toBe(45)
    expect(activeMinutes([])).toBe(0)
  })

  it('writes hours and minutes the way the table shows them', () => {
    expect(fmtActive(135)).toBe('2 h 15 m')
    expect(fmtActive(120)).toBe('2 h')
    expect(fmtActive(45)).toBe('45 m')
  })
})

describe('dayLead', () => {
  const name = (key: string | null) => (key === null ? NO_PROJECT_LABEL : key === 'H' ? 'Harbour Portal' : 'Atlas Migration')
  const lead = (specs: Array<[string, string[], string | null]>) => {
    const p = new Map(specs.map(([id, , k]) => [id, k]))
    const stretch = busiestStretch(specs.map(([id, w]) => work(id, ...w)))
    return dayLead(specs.length, stretch, (id) => ({ key: p.get(id) ?? null, name: name(p.get(id) ?? null) }))
  }
  const text = (parts: ReturnType<typeof lead>) => parts.map((p) => p.text).join('')

  it('says the peak, the stretch and how many of those were on the commonest project', () => {
    const parts = lead([
      ['a', ['14:15', '14:30'], 'H'],
      ['b', ['14:15', '14:30'], 'H'],
      ['c', ['14:15', '14:30'], 'H'],
      ['d', ['14:15', '14:30'], 'A'],
    ])
    expect(text(parts)).toBe('You ran up to 4 sessions at once between 14:15 and 14:45. Three were on Harbour Portal.')
    expect(parts.filter((p) => p.strong).map((p) => p.text)).toEqual(['4 sessions at once'])
  })

  it('says all of them when they share a project, and no project in plain words', () => {
    expect(text(lead([['a', ['09:00'], 'H'], ['b', ['09:00'], 'H']]))).toBe(
      'You ran up to 2 sessions at once between 09:00 and 09:15. All two were on Harbour Portal.',
    )
    expect(text(lead([['a', ['09:00'], null], ['b', ['09:00'], null]]))).toContain('All two were not on a project.')
  })

  it('leaves the project sentence out when no two share one', () => {
    expect(text(lead([['a', ['09:00'], 'H'], ['b', ['09:00'], 'A']]))).toBe('You ran up to 2 sessions at once between 09:00 and 09:15.')
  })

  it('says so plainly for one session at a time, one session, none with usage, and none at all', () => {
    expect(text(lead([['a', ['09:00'], null], ['b', ['11:00'], null]]))).toBe('You ran one session at a time.')
    expect(text(lead([['a', ['09:00'], null]]))).toBe('You ran one session.')
    expect(text(dayLead(2, null, () => ({ key: null, name: NO_PROJECT_LABEL })))).toBe('No session recorded usage on this day.')
    expect(text(dayLead(0, null, () => ({ key: null, name: NO_PROJECT_LABEL })))).toBe('No sessions were recorded on this day.')
  })
})
