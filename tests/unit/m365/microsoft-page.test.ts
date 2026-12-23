// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { creditFigures, jobFunctionRow, type ServiceDayRow } from '../../../server/m365/microsoft-credits'
import { microsoftHeadline } from '../../../server/m365/microsoft-page'
import { seatsCsv, seatTree, type OrgUnitNode } from '../../../server/m365/seat-tree'
import type { MicrosoftSeatRow } from '../../../shared/reports/microsoft-page'

const unit = (id: string, parentId: string | null, name: string, isDefault = false, regionName = 'APAC'): OrgUnitNode => ({ id, parentId, name, isDefault, regionName })
const held = (orgUnitId: string | null, seats: number, idle: number | null) => ({ orgUnitId, seats, idle })
const total = (rows: readonly MicrosoftSeatRow[]) => rows.reduce((a, r) => a + r.seats, 0)

const UNITS = [
  unit('def', null, 'Default', true),
  unit('eng', 'def', 'Engineering'),
  unit('plat', 'eng', 'Platform'),
  unit('core', 'plat', 'Core'),
  unit('qual', 'eng', 'Quality'),
  unit('con', null, 'Consulting', false, 'EMEA'),
  unit('empty', 'def', 'Empty'),
]
const COUNTS = [held('eng', 3, 1), held('plat', 4, 2), held('core', 5, 0), held('con', 6, 6), held('def', 2, 1), held(null, 7, 3)]

describe('seats by top-level Business Unit', () => {
  const rows = seatTree(UNITS, COUNTS, 30)

  it('has a row per unit under the default unit or under nothing, then the default unit and people with no unit', () => {
    expect(rows.map((r) => [r.kind, r.name, r.seats, r.idle, r.active])).toEqual([
      ['unit', 'Engineering', 12, 3, 9],
      ['unit', 'Consulting', 6, 6, 0],
      ['default', 'Default, APAC', 2, 1, 1],
      ['none', 'Not in TokenScope yet', 7, 3, 4],
    ])
  })

  it('adds up at every level', () => {
    expect(total(rows)).toBe(COUNTS.reduce((a, c) => a + c.seats, 0))
    const check = (r: MicrosoftSeatRow) => {
      if (!r.children.length) return
      expect(total(r.children)).toBe(r.seats)
      expect(r.children.reduce((a, c) => a + c.idle!, 0)).toBe(r.idle)
      expect(r.children.reduce((a, c) => a + c.idleMonthlyUsd!, 0)).toBe(r.idleMonthlyUsd)
      r.children.forEach(check)
    }
    rows.forEach(check)
  })

  it('lists the people a unit holds itself after its sub-units, at every depth', () => {
    const eng = rows[0]!
    expect(eng.children.map((c) => [c.kind, c.name, c.seats])).toEqual([
      ['unit', 'Platform', 9],
      ['direct', 'Directly in Engineering', 3],
    ])
    expect(eng.children[0]!.children.map((c) => [c.name, c.seats])).toEqual([
      ['Core', 5],
      ['Directly in Platform', 4],
    ])
  })

  it('has no dollars without a price, and no idle count for a row that holds an unknown one', () => {
    expect(seatTree(UNITS, COUNTS, null).every((r) => r.idleMonthlyUsd === null)).toBe(true)
    const partly = seatTree(UNITS, [held('eng', 3, 1), held('core', 5, null)], 30)
    expect(partly[0]).toMatchObject({ seats: 8, idle: null, active: null, idleMonthlyUsd: null })
  })

  it('counts a unit it does not know with the people who have none, never drops it', () => {
    expect(seatTree(UNITS, [held('gone', 4, 1), held(null, 1, 1)], 30)).toEqual([expect.objectContaining({ kind: 'none', seats: 5, idle: 2 })])
    expect(seatTree(UNITS, [], 30)).toEqual([])
  })

  it('says the region of top-level units that share a name, in the table and the file, and of no other', () => {
    const twins = [...UNITS, unit('con2', 'def', 'Consulting'), unit('con2-sub', 'con2', 'Advice'), unit('eng2', null, 'Engineering', false, 'EMEA')]
    const rows = seatTree(twins, [...COUNTS, held('con2', 1, 0), held('con2-sub', 2, 0)], 30)
    expect(rows.map((r) => r.name)).toEqual(['Engineering', 'Consulting, EMEA', 'Consulting, APAC', 'Default, APAC', 'Not in TokenScope yet'])
    expect(seatsCsv(rows)).toContain('2,Advice,"Consulting, APAC",2')
  })

  it('exports each row with its level and parent, and leaves an unknown count empty', () => {
    expect(seatsCsv(rows).split('\n').slice(0, 4)).toEqual([
      'level,business_unit,under,seats,active,idle,idle_usd_per_month',
      '1,Engineering,,12,9,3,90.00',
      '2,Platform,Engineering,9,7,2,60.00',
      '3,Core,Platform,5,5,0,0.00',
    ])
    expect(seatsCsv(seatTree(UNITS, [held('con', 2, null)], 30)).trim().split('\n')[1]).toBe('1,Consulting,,2,,,')
  })
})

describe('credits per day and by service', () => {
  const row = (day: string, state: string, serviceId: string | null, credits: number | null): ServiceDayRow => ({ day, state, serviceId, credits })
  const range = { from: '2026-10-28', to: '2026-12-22', monthStart: '2026-12-01' }

  it('starts at the first day Microsoft was asked about and leaves an unreported day a gap', () => {
    const f = creditFigures(
      [row('2026-12-19', 'complete', 'Cowork', 10), row('2026-12-19', 'complete', 'CopilotChat', 5), row('2026-12-20', 'missing', null, null), row('2026-12-22', 'provisional', 'Cowork', 2)],
      range,
    )
    expect(f.days).toEqual([
      { day: '2026-12-19', credits: 15, settling: false },
      { day: '2026-12-20', credits: null, settling: false },
      { day: '2026-12-21', credits: null, settling: false },
      { day: '2026-12-22', credits: 2, settling: true },
    ])
    expect(f).toMatchObject({ asOf: '2026-12-22', total: 17, missingDays: 20 })
    expect(f.services).toEqual([
      { serviceId: 'Cowork', name: 'Cowork', credits: 12 },
      { serviceId: 'CopilotChat', name: 'Copilot Chat', credits: 5 },
    ])
  })

  it('counts only this month in the total and the services, and a reported day with no use as zero', () => {
    const f = creditFigures([row('2026-11-30', 'complete', 'Cowork', 99), row('2026-12-01', 'complete', null, null)], { ...range, to: '2026-12-01' })
    expect(f).toMatchObject({ asOf: '2026-12-01', total: 0, missingDays: 0, services: [] })
    expect(f.days).toEqual([
      { day: '2026-11-30', credits: 99, settling: false },
      { day: '2026-12-01', credits: 0, settling: false },
    ])
  })

  it('has no total to show on the first day of a month, or before any read', () => {
    expect(creditFigures([row('2026-11-30', 'complete', 'Cowork', 99)], { ...range, to: '2026-11-30' })).toMatchObject({ asOf: null, total: 0, missingDays: 0 })
    expect(creditFigures([], range)).toEqual({ asOf: null, total: 0, missingDays: 22, services: [], days: [] })
  })

  it('counts the days of the month before a first pull that stopped half way as missing, and leaves them off the chart', () => {
    const half = Array.from({ length: 12 }, (_, i) => row(`2026-12-${11 + i}`, 'complete', 'Cowork', 1))
    const f = creditFigures(half, range)
    expect(f.days[0]!.day).toBe('2026-12-11')
    expect(f).toMatchObject({ total: 12, missingDays: 10 })
    const whole = Array.from({ length: 23 }, (_, i) => row(new Date(Date.UTC(2026, 10, 30 + i)).toISOString().slice(0, 10), 'complete', 'Cowork', 1))
    expect(creditFigures(whole, range)).toMatchObject({ total: 22, missingDays: 0 })
  })

  it('names the place of people with no job function, and divides by the people who used a credit', () => {
    expect(jobFunctionRow('jf:Finance', 4, 100)).toMatchObject({ label: 'Finance', perPerson: 25 })
    expect(jobFunctionRow('__no_job_function', 2, 10)).toMatchObject({ label: 'No job function', perPerson: 5 })
  })
})

describe('the headline sentence', () => {
  const base = { seats: 10, idle: 1 as number | null, namesHidden: false, reportRefreshDate: '2026-06-01' as string | null, idleIsEstimate: false, idleMonthlyUsd: 30, limits: null }
  const text = (f: Parameters<typeof microsoftHeadline>[0]) => microsoftHeadline(f).headline

  it('stresses a part that is in the sentence, word for word', () => {
    for (const f of [base, { ...base, idle: 5, idleIsEstimate: true }, { ...base, idle: 0, idleMonthlyUsd: 0 }]) {
      const h = microsoftHeadline(f)
      expect(h.headline).toContain(h.headlineStrong)
    }
    expect(text(base)).toBe('The company pays for 1 Copilot seat nobody used in 28 days: $30 a month.')
    expect(microsoftHeadline({ ...base, idle: null }).headlineStrong).toBeNull()
  })

  it('says why an idle count is unknown', () => {
    const unknown = { ...base, idle: null }
    expect(text({ ...unknown, reportRefreshDate: null })).toBe("The company has 10 Copilot seats; Microsoft's last usage report was empty, so idle seats cannot be counted.")
    expect(text({ ...unknown, namesHidden: true })).toBe('The company has 10 Copilot seats; Microsoft hides names here, so idle seats cannot be counted.')
    expect(text(unknown)).toBe('The company has 10 Copilot seats; idle seats are counted after the next complete directory read.')
    expect(text({ ...unknown, seats: null })).toBe('Copilot seats have not been read yet.')
    expect(text({ ...base, seats: 0, idle: 0 })).toBe('The company has no Copilot seats.')
  })

  it('drops the limit sentence when limits are unreadable and says nobody when none is at a limit', () => {
    expect(text(base)).not.toMatch(/limit/)
    expect(text({ ...base, limits: { atOrOver: 0, onProjectWithBudgetLeft: 0 } })).toContain("Nobody is at their Microsoft limit by TokenScope's count.")
  })
})
