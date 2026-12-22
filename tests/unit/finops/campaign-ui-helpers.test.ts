import { describe, expect, it } from 'vitest'
import {
  GUARDRAIL_VERDICT_TEXT,
  avoidedText,
  decisionText,
  formatMeasure,
  guardrailText,
  guardrailVerdict,
  progressText,
  targetText,
} from '../../../app/utils/finops-campaign'
import { daysBetween, lastKnown, polylineRuns, separateLabels, settledPoints, valueScale } from '../../../app/utils/finops-campaign-chart'
import {
  buildAudience,
  emptyForm,
  formErrors,
  formFromSummary,
  parseTarget,
  targetToText,
  toInput,
  toPatch,
  type CampaignFormState,
} from '../../../app/utils/finops-campaign-form'
import { formatDayShort, usdAbout } from '../../../app/utils/finops-format'
import { CampaignInput, TARGET_VALUE_MAX } from '../../../shared/schemas/finops-campaign'
import { OWNER_ID, UNIT_ID, detailBody } from './campaign-ui-fixture'

describe('campaign wording', () => {
  it('formats shares as percentages and cost per day in dollars and cents', () => {
    expect(formatMeasure('frontier-share', 0.581)).toBe('58%')
    expect(formatMeasure('cost-per-active-day', 10.6)).toBe('$10.60')
    expect(formatMeasure('cache-reuse', null)).toBe('No data')
  })

  it('says under for a measure that should fall and over for one that should rise', () => {
    expect(targetText('frontier-share', { value: 0.6, byDay: 90 })).toBe('Frontier model share of spend under 60% by day 90')
    expect(targetText('cache-reuse', { value: 0.5, byDay: 60 })).toBe('Context read from cache over 50% by day 60')
  })

  it('names the checkpoint when the decision falls on one, the date otherwise', () => {
    expect(decisionText({ startDay: '2026-11-10', decisionDay: '2027-02-08' })).toBe('Keep or stop at day 90 (8 Feb)')
    expect(decisionText({ startDay: '2026-11-10', decisionDay: '2027-01-20' })).toBe('Keep or stop on 20 Jan 2027')
  })

  it('says when a campaign starts, how far it is, and when it has passed day 90', () => {
    expect(progressText(null, '2027-01-05')).toBe('starts 5 Jan 2027')
    expect(progressText(34, '2026-11-10')).toBe('day 34 of 90')
    expect(progressText(104, '2026-11-10')).toBe('day 104, past day 90')
  })

  it('rounds the dollars avoided and gives no estimate for none or a negative', () => {
    expect(avoidedText({ avoidedUsdPerMonth: 4123 })).toBe('about $4,100 a month avoided')
    expect(avoidedText({ avoidedUsdPerMonth: 437 })).toBe('about $440 a month avoided')
    expect(avoidedText({ avoidedUsdPerMonth: null })).toBe('No dollar estimate at this checkpoint')
    expect(avoidedText({ avoidedUsdPerMonth: 0 })).toBe('No dollar estimate at this checkpoint')
    expect(usdAbout(1250)).toBe('$1,300')
  })

  it('writes dates in UTC whatever the reader time zone', () => {
    expect(formatDayShort('2026-12-01')).toBe('1 Dec')
  })
})

describe('guardrail', () => {
  const g = () => detailBody().result.guardrail

  it('holds while active developers stay within 5% of the baseline, and falls below that', () => {
    const v = g()
    expect(guardrailVerdict(v)).toBe('held')
    v.activeDevelopersPerWeek = { before: 100, after: 95 }
    expect(guardrailVerdict(v)).toBe('held')
    v.activeDevelopersPerWeek = { before: 100, after: 94 }
    expect(guardrailVerdict(v)).toBe('fell')
  })

  it('speaks of active developers only, never of work or pull requests it did not measure', () => {
    for (const text of [guardrailText(g()), ...Object.values(GUARDRAIL_VERDICT_TEXT)]) expect(text).not.toMatch(/\bwork\b|pull request/i)
  })

  it('gives no verdict when one side of active developers is not known', () => {
    const half = g()
    half.activeDevelopersPerWeek = { before: 182, after: null }
    expect(guardrailVerdict(half)).toBeNull()
  })

  it('gives no verdict, never "too small", when the baseline developer count is not known', () => {
    const unknown = g()
    unknown.baselineDevelopers = null
    expect(guardrailVerdict(unknown)).toBeNull()
  })

  it('gives no verdict before there is a window after the start', () => {
    const none = g()
    none.window = null
    expect(guardrailVerdict(none)).toBeNull()
  })

  it('is too small to judge under 5 active developers in the baseline, even when they fell', () => {
    const small = g()
    small.baselineDevelopers = 4
    small.activeDevelopersPerWeek = { before: 4, after: 1 }
    expect(guardrailVerdict(small)).toBe('too-small')
    small.baselineDevelopers = 5
    expect(guardrailVerdict(small)).toBe('fell')
  })

  it('keeps the numbers beside the too-small sentence', () => {
    const small = g()
    small.baselineDevelopers = 3
    expect(`${guardrailText(small)} ${GUARDRAIL_VERDICT_TEXT[guardrailVerdict(small)!]}`).toBe(
      'active developers 182 to 184 a week. Too small to judge: the 8 weeks before had fewer than 5 active developers.',
    )
  })
})

describe('campaign chart helpers', () => {
  it('counts whole UTC days across a year end', () => {
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3)
    expect(daysBetween('2026-09-15', '2027-02-08')).toBe(146)
  })

  it('keeps settled days only', () => {
    const pts = [
      { day: '2026-12-12', audience: 1, rest: 1 },
      { day: '2026-12-13', audience: 1, rest: 1 },
      { day: '2026-12-14', audience: 1, rest: 1 },
    ]
    expect(settledPoints(pts, '2026-12-13').map((p) => p.day)).toEqual(['2026-12-12', '2026-12-13'])
  })

  it('keeps a share scale inside 0 to 100% with the data inside it', () => {
    const s = valueScale('frontier-share', [0.58, 0.81, 0.79, null])
    expect(s.min).toBeGreaterThanOrEqual(0)
    expect(s.max).toBeLessThanOrEqual(1)
    expect(s.min).toBeLessThanOrEqual(0.58)
    expect(s.max).toBeGreaterThanOrEqual(0.81)
    expect(s.ticks[0]).toBeCloseTo(s.min)
    expect(s.ticks[s.ticks.length - 1]).toBeCloseTo(s.max)
  })

  it('widens a flat series so its line is not drawn on an edge', () => {
    const s = valueScale('cost-per-active-day', [12, 12, 12])
    expect(s.min).toBeLessThan(12)
    expect(s.max).toBeGreaterThan(12)
  })

  it('draws a default scale when there is no data', () => {
    expect(valueScale('frontier-share', [null, null])).toMatchObject({ min: 0, max: 1 })
  })

  it('runs the line across a weekend and a holiday beside it, never drawing an idle day as zero', () => {
    const pts = [0.5, null, null, null, 0.4, 0.3].map((audience, i) => ({ day: `2026-12-0${i + 4}`, audience, rest: null }))
    expect(polylineRuns(pts, 'audience', (d) => Number(d.slice(8)), (v) => v * 10)).toEqual(['4.0,5.0 8.0,4.0 9.0,3.0'])
    expect(polylineRuns(pts, 'rest', () => 0, () => 0)).toEqual([])
    expect(lastKnown(pts, 'audience')).toEqual({ day: '2026-12-09', value: 0.3 })
    expect(lastKnown(pts, 'rest')).toBeNull()
  })

  it('breaks the line where usage stopped for longer than that', () => {
    const pts = [null, 0.5, null, null, null, null, 0.4, 0.3, null].map((audience, i) => ({ day: `2026-12-0${i + 1}`, audience, rest: null }))
    expect(polylineRuns(pts, 'audience', (d) => Number(d.slice(8)), (v) => v * 10)).toEqual(['2.0,5.0', '7.0,4.0 8.0,3.0'])
  })

  it('pushes two end labels apart when they would overlap, keeping their order', () => {
    expect(separateLabels(100, 300, 40)).toEqual([100, 300])
    expect(separateLabels(100, 110, 40)).toEqual([85, 125])
    expect(separateLabels(110, 100, 40)).toEqual([125, 85])
  })
})

describe('campaign form', () => {
  const filled = (): CampaignFormState => ({
    ...emptyForm(),
    name: 'Sonnet by default',
    ask: 'Use Sonnet for routine work.',
    ownerTeammateId: OWNER_ID,
    lever: 'R1',
    measure: 'frontier-share',
    targetText: '60',
    startDay: '2026-11-10',
    decisionDay: '2027-02-08',
    audienceKind: 'unit',
    audienceId: UNIT_ID,
  })

  it('accepts a decision date exactly 30 days after the start and refuses one a day earlier', () => {
    const at30 = { ...filled(), targetByDay: 30 as const, decisionDay: '2026-12-10' }
    expect(formErrors(at30)).toEqual({})
    expect(formErrors({ ...at30, decisionDay: '2026-12-09' }).decisionDay).toBe(
      'The decision date must be at least 30 days after the start, on or after 10 Dec 2026.',
    )
  })

  it("refuses a decision date before the target's checkpoint, as the server does", () => {
    expect(formErrors({ ...filled(), targetByDay: 90, decisionDay: '2027-02-07' }).decisionDay).toBe(
      "The decision date must be on or after the target's checkpoint, day 90: on or after 8 Feb 2027.",
    )
    expect(formErrors({ ...filled(), targetByDay: 90, decisionDay: '2027-02-08' })).toEqual({})
  })

  it("starts a new form on the server's today, never the browser's", () => {
    expect(emptyForm({ today: '2026-12-18', settledThrough: '2026-12-17' }).startDay).toBe('2026-12-18')
    expect(emptyForm().startDay).toBe('')
  })

  it('reads a share target as a percentage and refuses one over 100', () => {
    expect(parseTarget('frontier-share', '60')).toBe(0.6)
    expect(parseTarget('frontier-share', '120')).toBeNull()
    expect(parseTarget('cost-per-active-day', '10.5')).toBe(10.5)
    expect(parseTarget('cost-per-active-day', '-1')).toBeNull()
  })

  it('keeps a target at its stored precision through the form and back', () => {
    for (const [measure, value] of [
      ['frontier-share', 0.123456],
      ['frontier-share', 0.3],
      ['cache-reuse', 0.000001],
      ['cost-per-active-day', 12.345678],
    ] as const) {
      const text = targetToText(measure, value)
      expect(parseTarget(measure, text), `${measure} ${value}`).toBe(value)
    }
    expect(targetToText('frontier-share', 0.123456)).toBe('12.3456')
    expect(parseTarget('frontier-share', '12.34567')).toBeNull()
    expect(formErrors({ ...filled(), targetText: '12.34567' }).targetText).toBe(
      'Enter a percentage from 0 to 100, with at most 4 decimal places.',
    )
  })

  it('refuses a measure that does not belong to the lever', () => {
    expect(formErrors({ ...filled(), measure: 'cache-reuse' }).measure).toBe('This measure does not belong to the lever.')
  })

  it('needs a choice for every audience except the whole organisation', () => {
    expect(buildAudience('organisation', '')).toEqual({ kind: 'organisation' })
    expect(buildAudience('group', '')).toBeNull()
    expect(buildAudience('group', 'oid-1')).toEqual({ kind: 'group', managerOid: 'oid-1' })
    expect(formErrors({ ...filled(), audienceId: '' }).audienceId).toBe('Choose who the campaign is for.')
  })

  it('builds the create body with the target as a fraction', () => {
    expect(toInput(filled())).toEqual({
      name: 'Sonnet by default',
      ask: 'Use Sonnet for routine work.',
      ownerTeammateId: OWNER_ID,
      lever: 'R1',
      measure: 'frontier-share',
      target: { value: 0.6, byDay: 90 },
      startDay: '2026-11-10',
      decisionDay: '2027-02-08',
      audience: { kind: 'unit', unitId: UNIT_ID },
    })
    expect(toInput({ ...filled(), name: ' ' })).toBeNull()
  })

  it('sends only the fields that changed, and only name, ask and owner once the campaign has started', () => {
    const initial = filled()
    expect(toPatch(initial, initial, false)).toEqual({})
    expect(toPatch({ ...initial, name: 'Sonnet first ' }, initial, true)).toEqual({ name: 'Sonnet first' })
    expect(toPatch({ ...initial, name: 'Sonnet first', targetText: '50' }, initial, true)).toEqual({ name: 'Sonnet first' })
    expect(toPatch({ ...initial, targetText: '50' }, initial, false)).toEqual({ target: { value: 0.5, byDay: 90 } })
    expect(toPatch({ ...initial, audienceKind: 'organisation', audienceId: '' }, initial, false)).toEqual({
      audience: { kind: 'organisation' },
    })
    expect(toPatch({ ...initial, name: ' ' }, initial, false)).toBeNull()
  })

  it('never re-sends a target it did not change, so a stored 12.3456% stays 12.3456%', () => {
    const body = detailBody()
    body.campaign.target = { value: 0.123456, byDay: 90 }
    const initial = formFromSummary(body.campaign)
    expect(initial.targetText).toBe('12.3456')
    expect(toPatch({ ...initial, name: 'Renamed' }, initial, false)).toEqual({ name: 'Renamed' })
    expect(toPatch({ ...initial, targetByDay: 60, decisionDay: '2027-02-08' }, initial, false)).toEqual({
      target: { value: 0.123456, byDay: 60 },
    })
  })

  it('takes a stored target of 0 back through the edit form, so a started campaign can still be renamed', () => {
    for (const measure of ['frontier-share', 'cost-per-active-day'] as const) {
      const body = detailBody()
      body.campaign.measure = measure
      body.campaign.target = { value: 0, byDay: 90 }
      const initial = formFromSummary(body.campaign)
      expect(initial.targetText, measure).toBe('0')
      expect(formErrors(initial, initial), measure).toEqual({})
      expect(toPatch({ ...initial, name: 'Renamed' }, initial, true), measure).toEqual({ name: 'Renamed' })
      expect(toInput(initial)?.target, measure).toEqual({ value: 0, byDay: 90 })
    }
  })

  it("accepts exactly the targets the server's contract accepts, for every measure", () => {
    const base = formFromSummary(detailBody().campaign)
    expect(CampaignInput.safeParse(toInput(base)).success).toBe(true)
    const cases = [
      ['frontier-share', [0, 0.000001, 0.5, 1, 1.000001]],
      ['cost-per-active-day', [0, 0.000001, 12.5, TARGET_VALUE_MAX, TARGET_VALUE_MAX + 1]],
    ] as const
    for (const [measure, values] of cases)
      for (const value of values) {
        const form = { ...base, measure, targetText: targetToText(measure, value) }
        const server = CampaignInput.safeParse({ ...toInput(base), measure, target: { value, byDay: base.targetByDay } }).success
        expect(parseTarget(measure, form.targetText) !== null, `${measure} ${value}`).toBe(server)
        expect(formErrors(form).targetText === undefined, `${measure} ${value}`).toBe(server)
      }
    expect(formErrors({ ...base, measure: 'cost-per-active-day', targetText: '-1' }).targetText).toBe(
      'Enter a dollar amount from 0 to 99,999,999, with at most 6 decimal places.',
    )
  })

  it('keeps a reporting line whose manager is hidden: valid while unchanged, and never sent back', () => {
    const body = detailBody()
    body.campaign.audience = { kind: 'group', managerOid: null }
    const initial = formFromSummary(body.campaign)
    expect(initial.audienceId).toBe('')
    expect(formErrors(initial, initial)).toEqual({})
    expect(toPatch({ ...initial, ask: 'Clear between tasks.' }, initial, true)).toEqual({ ask: 'Clear between tasks.' })
    expect(toPatch({ ...initial, ask: 'Clear between tasks.' }, initial, false)).toEqual({ ask: 'Clear between tasks.' })
    expect(formErrors({ ...initial, audienceKind: 'unit' }, initial).audienceId).toBe('Choose who the campaign is for.')
  })

  it('fills the edit form from a campaign, with the share target in percent', () => {
    const f = formFromSummary(detailBody().campaign)
    expect(f.targetText).toBe('60')
    expect(f.audienceKind).toBe('unit')
    expect(f.audienceId).toBe(UNIT_ID)
    expect(formErrors(f)).toEqual({})
  })
})
