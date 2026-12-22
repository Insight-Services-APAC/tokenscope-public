import { campaignWindows, type CampaignDetailBody, type CampaignResult, type CheckpointResult, type SeriesPoint } from '../../../shared/finops/campaigns'
import { shiftUtcDay } from '../../../shared/reports/clock'

export const CAMPAIGN_ID = '9a1e0000-0000-4000-8000-000000000c01'
export const UNIT_ID = '9a1e0000-0000-4000-8000-000000000c02'
export const OWNER_ID = '9a1e0000-0000-4000-8000-000000000c03'

function series(from: string, through: string, audience: (i: number) => number | null, rest: (i: number) => number | null): SeriesPoint[] {
  const out: SeriesPoint[] = []
  for (let d = from, i = 0; d <= through; d = shiftUtcDay(d, 1), i++) out.push({ day: d, audience: audience(i), rest: rest(i) })
  return out
}

export function detailBody(): CampaignDetailBody & { result: CampaignResult } {
  const clock = { today: '2026-12-14', settledThrough: '2026-12-13' }
  const windows = campaignWindows('2026-11-10', clock.settledThrough)
  const checkpoints: CheckpointResult[] = windows.checkpoints.map((w) =>
    w.day === 30
      ? {
          day: 30,
          date: w.date,
          early: true,
          reached: true,
          primary: { measure: 'frontier-share', audience: { before: 0.81, after: 0.58 }, rest: { before: 0.79, after: 0.76 } },
          second: { measure: 'cost-per-active-day', audience: { before: 13.9, after: 10.6 }, rest: { before: 11.8, after: 11.4 } },
          targetMet: null,
          avoidedUsdPerMonth: 4123,
          peopleChanged: { available: true, changed: 112, had: 140, audience: 184 },
        }
      : { day: w.day, date: w.date, early: false, reached: false, primary: null, second: null, targetMet: null, avoidedUsdPerMonth: null, peopleChanged: null },
  )
  return {
    clock,
    campaign: {
      id: CAMPAIGN_ID,
      name: 'Sonnet by default for routine work',
      ask: 'Use Sonnet for routine work and keep Opus for hard problems.',
      lever: 'R1',
      leverName: 'Model routing',
      measure: 'frontier-share',
      secondMeasure: 'cost-per-active-day',
      target: { value: 0.6, byDay: 90 },
      startDay: '2026-11-10',
      decisionDay: '2027-02-08',
      audience: { kind: 'unit', unitId: UNIT_ID },
      owner: { teammateId: OWNER_ID, name: 'Isabel Moreno' },
      locked: true,
      archivedAt: null,
    },
    result: {
      computedThrough: clock.settledThrough,
      computedAt: '2026-12-14T01:00:00.000Z',
      windows,
      audience: { kind: 'unit', id: UNIT_ID, name: 'Cloud Platforms', members: 184 },
      reference: { name: 'The rest of the organisation', members: 228 },
      baseline: { primary: { audience: 0.81, rest: 0.79 }, second: { audience: 13.9, rest: 11.8 } },
      current: {
        window: { from: '2026-11-30', to: '2026-12-13' },
        primary: { measure: 'frontier-share', audience: { before: 0.81, after: 0.58 }, rest: { before: 0.79, after: 0.76 } },
        second: { measure: 'cost-per-active-day', audience: { before: 13.9, after: 10.6 }, rest: { before: 11.8, after: 11.4 } },
      },
      series: {
        primary: {
          measure: 'frontier-share',
          points: series(windows.chart.from, clock.settledThrough, (i) => (i < 56 ? 0.81 : 0.6), () => 0.78),
        },
        second: {
          measure: 'cost-per-active-day',
          points: series(windows.chart.from, clock.settledThrough, (i) => (i < 56 ? 13.9 : 10.6), () => 11.6),
        },
      },
      checkpoints,
      remainingPotential: { range: { low: 900, high: 1800 }, leverDay: '2026-12-13' },
      guardrail: {
        window: { from: '2026-11-30', to: '2026-12-13' },
        activeDevelopersPerWeek: { before: 182, after: 184 },
        baselineDevelopers: 190,
      },
    },
    resultUnknown: null,
    annotations: [
      {
        id: '9a1e0000-0000-4000-8000-000000000c04',
        day: '2026-12-01',
        title: 'Claude Opus price change',
        note: 'Applies to both groups.',
        campaignId: null,
        createdBy: { teammateId: OWNER_ID, name: 'Isabel Moreno' },
      },
    ],
  }
}
