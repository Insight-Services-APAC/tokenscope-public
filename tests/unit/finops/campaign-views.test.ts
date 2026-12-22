// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  UNKNOWN_AUDIENCE,
  UNNAMED_REPORTING_LINE,
  audienceLabel,
  campaignSummary,
  groupWithheld,
  latestReading,
  listRow,
  myCampaignCard,
} from '../../../server/finops/campaign-views'
import { readResultBody } from '../../../server/finops/campaign-result-body'
import { remainingPotentialOf, type RemainingRow } from '../../../server/finops/campaign-data'
import type { CampaignRow } from '../../../server/finops/campaign-rows'
import {
  campaignWindows,
  secondMeasureOf,
  type CampaignAudience,
  type CampaignResult,
  type CheckpointResult,
} from '../../../shared/finops/campaigns'

const OWNER = '9a1e0000-0000-4000-8000-000000000031'
const CLOCK = { today: '2026-12-18', settledThrough: '2026-12-17' }

const row = (over: Partial<CampaignRow> = {}): CampaignRow => ({
  id: '9a1e0000-0000-4000-8000-000000000030',
  name: 'Route routine work',
  ask: 'Use Sonnet for routine edits.',
  ownerTeammateId: OWNER,
  lever: 'R1',
  measure: 'frontier-share',
  targetValue: 0.4,
  targetDay: 60,
  startDay: '2026-11-10',
  decisionDay: '2027-01-09',
  audience: { kind: 'organisation' },
  archivedAt: null,
  archivedBy: null,
  createdBy: OWNER,
  createdAt: '2026-11-01T09:30:00.000Z',
  updatedAt: '2026-11-01T09:30:00.000Z',
  ...over,
})

const reading = (before: number | null, after: number | null) => ({
  measure: 'frontier-share' as const,
  audience: { before, after },
  rest: null,
})

const checkpoint = (day: 30 | 60 | 90, date: string, reached: boolean): CheckpointResult => ({
  day,
  date,
  early: day === 30,
  reached,
  primary: reached ? reading(0.6, 0.45) : null,
  second: null,
  targetMet: reached ? false : null,
  avoidedUsdPerMonth: null,
  peopleChanged: null,
})

const result = (members: number, kind: CampaignAudience['kind'] = 'organisation', name = 'Everyone'): CampaignResult => ({
    computedThrough: '2026-12-17',
    computedAt: '2026-12-18T02:00:00.000Z',
    windows: campaignWindows('2026-11-10', '2026-12-17'),
    audience: { kind, id: null, name, members },
    reference: null,
    baseline: { primary: { audience: 0.6, rest: null }, second: null },
    current: { window: { from: '2026-12-04', to: '2026-12-17' }, primary: reading(0.6, 0.5), second: null },
    series: { primary: { measure: 'frontier-share', points: [] }, second: null },
    checkpoints: [
      checkpoint(30, '2026-12-10', true),
      checkpoint(60, '2027-01-09', false),
      checkpoint(90, '2027-02-08', false),
    ],
    remainingPotential: null,
    guardrail: {
      window: { from: '2026-12-04', to: '2026-12-17' },
      activeDevelopersPerWeek: { before: 30, after: 31 },
      baselineDevelopers: 34,
    },
  })

const gone = (): CampaignResult => ({
  ...result(0, 'unit', 'Audience no longer found'),
  audience: { kind: 'unit', id: null, name: 'Audience no longer found', members: 0, gone: true },
})

describe('the stored campaign result', () => {
  it('reads a body that holds the whole contract, and gives it back as stored', () => {
    expect(readResultBody(result(40))).toEqual(result(40))
    expect(readResultBody(JSON.parse(JSON.stringify(gone())))).toEqual(gone())
    for (const remainingPotential of [
      { range: { low: 5, high: 10 }, leverDay: '2026-12-17' },
      { notPriced: 'Not priced: no rate line for claude-opus-4', leverDay: '2026-12-17' },
    ]) {
      const body = { ...result(40), remainingPotential }
      expect(readResultBody(body)).toEqual(body)
    }
  })

  const noCheckpoints: Partial<CampaignResult> = result(40)
  delete noCheckpoints.checkpoints
  it.each([
    ['not an object', 'x'],
    ['no computed-through day', { ...result(40), computedThrough: 'yesterday' }],
    ['members not a number', { ...result(40), audience: { kind: 'organisation', id: null, name: 'All', members: '40' } }],
    ['no checkpoints', noCheckpoints],
    ['a checkpoint without a date', { ...result(40), checkpoints: [{ day: 30, reached: true, primary: null }] }],
    ['a reading as text', { ...result(40), current: { window: { from: '2026-12-04', to: '2026-12-17' }, primary: { measure: 'frontier-share', audience: { before: '1', after: 2 }, rest: null }, second: null } }],
    ['a malformed guardrail', { ...result(40), guardrail: { window: null, activeDevelopersPerWeek: { before: null } } }],
    ['a guardrail count as text', { ...result(40), guardrail: { ...result(40).guardrail, baselineDevelopers: '34' } }],
    ['no series', { ...result(40), series: null }],
    ['windows without a baseline', { ...result(40), windows: { checkpoints: [] } }],
  ])('treats a body with %s as unknown, never as zeros and never a throw', (_what, body) => {
    expect(() => readResultBody(body)).not.toThrow()
    expect(readResultBody(body)).toBeNull()
  })
})

describe('campaign list rows', () => {
  it('says the audience is unknown, with no member count, when there is no usable result and the audience no longer resolves', () => {
    const r = listRow(row(), 'Fin Ops', null, null, CLOCK, true)
    expect(r.audienceName).toBe(UNKNOWN_AUDIENCE)
    expect(r.members).toBeNull()
    expect(r.latest).toBeNull()
    expect(r.computedThrough).toBeNull()
  })

  it('reads a stored result whose audience is gone as no result: no member count, never zero people', () => {
    const r = listRow(row({ audience: { kind: 'unit', unitId: '9a1e0000-0000-4000-8000-000000000034' } }), 'Fin Ops', gone(), null, CLOCK, true)
    expect(r).toMatchObject({ audienceName: UNKNOWN_AUDIENCE, members: null, latest: null, computedThrough: null })
  })

  it('takes the audience and the latest reached checkpoint from the stored result', () => {
    const r = listRow(row(), 'Fin Ops', result(40), null, CLOCK, true)
    expect(r).toMatchObject({ audienceName: 'Everyone', members: 40, dayIndex: 37, computedThrough: '2026-12-17' })
    expect(r.latest).toEqual({ day: 30, primary: reading(0.6, 0.45) })
  })

  it('names the manager behind a reporting line only while named people are on', () => {
    const group = row({ audience: { kind: 'group', managerOid: 'oid-mara' } })
    const ref = { kind: 'group' as const, id: 'oid-mara', name: 'Mara Holloway', members: 12 }
    expect(listRow(group, 'Fin Ops', null, ref, CLOCK, true).audienceName).toBe('Reporting line of Mara Holloway')
    const off = listRow(group, 'Fin Ops', null, ref, CLOCK, false)
    expect(off.audienceName).toBe(UNNAMED_REPORTING_LINE)
    expect(JSON.stringify(off)).not.toContain('Mara Holloway')
  })

  it('labels other audiences by their own name whatever the switch, and a gone reporting line as gone', () => {
    expect(audienceLabel({ kind: 'unit', id: 'u', name: 'Platform' }, false)).toBe('Platform')
    expect(audienceLabel({ kind: 'group', id: null, name: 'Audience no longer found' }, true)).toBe('Audience no longer found')
  })

  it('shows a missing owner as unknown and locks a campaign from its start day', () => {
    const s = campaignSummary(row({ startDay: CLOCK.today }), null, CLOCK, true)
    expect(s.owner).toEqual({ teammateId: OWNER, name: 'Unknown person' })
    expect(s.locked).toBe(true)
    expect(campaignSummary(row({ startDay: '2026-12-19' }), 'A', CLOCK, true).locked).toBe(false)
  })

  it("gives a reporting line's manager id only while named people are on, in the summary and the list row", () => {
    const group = row({ audience: { kind: 'group', managerOid: 'oid-mara' } })
    expect(campaignSummary(group, 'Fin Ops', CLOCK, true).audience).toEqual({ kind: 'group', managerOid: 'oid-mara' })
    expect(campaignSummary(group, 'Fin Ops', CLOCK, false).audience).toEqual({ kind: 'group', managerOid: null })
    const ref = { kind: 'group' as const, id: 'oid-mara', name: 'Mara Holloway', members: 12 }
    expect(JSON.stringify(listRow(group, 'Fin Ops', null, ref, CLOCK, false))).not.toContain('oid-mara')
    const unit = row({ audience: { kind: 'unit', unitId: '9a1e0000-0000-4000-8000-000000000034' } })
    expect(campaignSummary(unit, 'Fin Ops', CLOCK, false).audience).toEqual(unit.audience)
  })

  it('pairs a lever with cost per active day as its second measure, and none when that is the measure', () => {
    expect(secondMeasureOf('R1', 'frontier-share')).toBe('cost-per-active-day')
    expect(secondMeasureOf('R4', 'cost-per-active-day')).toBeNull()
  })

  it('has no latest reading before the first checkpoint is reached', () => {
    const r = result(40)
    expect(latestReading({ ...r, checkpoints: r.checkpoints.map((c) => ({ ...c, reached: false })) })).toBeNull()
  })
})

describe('My usage campaign cards', () => {
  it('shows the group baseline and latest figure, the day number and the next checkpoint', () => {
    const card = myCampaignCard(row(), result(40), 40, CLOCK)
    expect(card).toMatchObject({
      dayIndex: 37,
      audienceLabel: 'Your organisation',
      group: { baseline: 0.6, latest: 0.5, latestDay: '2026-12-17' },
      groupWithheld: null,
      nextCheckpoint: { day: 60, date: '2027-01-09' },
      leverName: 'Model routing',
    })
  })

  it('hides the group figures when the audience has fewer than five people or there is no result yet', () => {
    expect(myCampaignCard(row(), result(4), 4, CLOCK)).toMatchObject({ group: null, groupWithheld: 'under-five' })
    expect(myCampaignCard(row(), null, 40, CLOCK)).toMatchObject({ group: null, groupWithheld: 'no-result' })
  })

  it("judges five people by the audience's size today, not the count stored with the result", () => {
    expect(groupWithheld(result(40), 4)).toBe('under-five')
    expect(myCampaignCard(row(), result(40), 4, CLOCK)).toMatchObject({ group: null, groupWithheld: 'under-five' })
    expect(groupWithheld(result(4), 5)).toBeNull()
    expect(groupWithheld(null, 3)).toBe('under-five')
  })

  it('shows a result whose audience is gone as no result, naming no place', () => {
    const card = myCampaignCard(row({ audience: { kind: 'unit', unitId: '9a1e0000-0000-4000-8000-000000000034' } }), gone(), 40, CLOCK)
    expect(card).toMatchObject({ group: null, groupWithheld: 'no-result', audienceLabel: 'Your Business Unit' })
  })

  it('names nobody: no owner, no manager behind a reporting line, whatever the result holds', () => {
    const manager = 'Mara Holloway'
    const card = myCampaignCard(
      row({ audience: { kind: 'group', managerOid: 'oid-mara' } }),
      result(40, 'group', manager),
      40,
      CLOCK,
    )
    const json = JSON.stringify(card)
    expect(card.audienceLabel).toBe('Your reporting line')
    expect(json).not.toContain(manager)
    expect(json).not.toContain('oid-mara')
    expect(json).not.toContain(OWNER)
    expect(Object.keys(card)).not.toContain('owner')
  })

  it.each([
    [{ kind: 'region', regionId: '9a1e0000-0000-4000-8000-000000000033' }, 'APAC', 'Your region (APAC)', 'Your region'],
    [{ kind: 'unit', unitId: '9a1e0000-0000-4000-8000-000000000034' }, 'Platform', 'Your Business Unit (Platform)', 'Your Business Unit'],
    [{ kind: 'project', projectId: '9a1e0000-0000-4000-8000-000000000032' }, 'PAY Payments rebuild', 'Project PAY Payments rebuild', 'A project you are on'],
  ] as const)('labels a %o audience by the place it is drawn from, never a person', (audience, place, named, unnamed) => {
    const a = audience as CampaignAudience
    expect(myCampaignCard(row({ audience: a }), result(40, a.kind, place), 40, CLOCK).audienceLabel).toBe(named)
    expect(myCampaignCard(row({ audience: a }), null, 40, CLOCK).audienceLabel).toBe(unnamed)
  })

  it('has no next checkpoint once day 90 is reached', () => {
    expect(myCampaignCard(row({ startDay: '2026-09-01' }), null, 40, CLOCK).nextCheckpoint).toBeNull()
  })
})

describe('the remaining potential', () => {
  const DAY = '2026-12-17'
  const unpriced = { id: 'frontier-overreliance', headline: '', levers: ['R1'], range: null, pricing: { pricedUsd: 0, unpricedUsd: 9, noLineModels: ['claude-opus-4'], noWorkhorseModels: [] } }
  const priced = { ...unpriced, pricing: { ...unpriced.pricing, pricedUsd: 30 } }
  const row = (over: Partial<RemainingRow> = {}): RemainingRow => ({ pending: 0, low: '5', high: '10', frontier_findings: null, ...over })

  it('is unknown, never a sum, while anyone in the audience is still due a row, or nobody has one', () => {
    expect(remainingPotentialOf(row({ pending: 1 }), 'R4', DAY)).toBeNull()
    expect(remainingPotentialOf(row({ low: null, high: null }), 'R4', DAY)).toBeNull()
    expect(remainingPotentialOf(undefined, 'R4', DAY)).toBeNull()
    expect(remainingPotentialOf(row(), 'R4', DAY)).toEqual({ range: { low: 5, high: 10 }, leverDay: DAY })
  })

  it('reads a frontier lever with no priced finding as not priced, and sums it once any is priced', () => {
    expect(remainingPotentialOf(row({ low: '0', high: '0', frontier_findings: [unpriced, unpriced] }), 'R1', DAY)).toEqual({
      notPriced: 'Not priced: no rate line for claude-opus-4',
      leverDay: DAY,
    })
    expect(remainingPotentialOf(row({ frontier_findings: [unpriced, priced] }), 'R1', DAY)).toEqual({ range: { low: 5, high: 10 }, leverDay: DAY })
    expect(remainingPotentialOf(row({ low: '0', high: '0', frontier_findings: [unpriced] }), 'R9', DAY)).toEqual({ range: { low: 0, high: 0 }, leverDay: DAY })
    expect(remainingPotentialOf(row({ low: '0', high: '0', frontier_findings: [unpriced] }), 'R4', DAY)).toEqual({ range: { low: 0, high: 0 }, leverDay: DAY })
  })
})
