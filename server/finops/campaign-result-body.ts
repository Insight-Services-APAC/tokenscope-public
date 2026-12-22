import { z } from 'zod'
import {
  AUDIENCE_KINDS,
  CAMPAIGN_CHECKPOINTS,
  CAMPAIGN_MEASURES,
  type CampaignResult,
} from '../../shared/finops/campaigns'

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const Figure = z.number().nullable()
const Range = z.object({ from: Day, to: Day })
const CheckpointDay = z.literal(CAMPAIGN_CHECKPOINTS)
const Measure = z.enum(CAMPAIGN_MEASURES)
const BeforeAfter = z.object({ before: Figure, after: Figure })
const Pair = z.object({ audience: Figure, rest: Figure })

const Reading = z.object({ measure: Measure, audience: BeforeAfter, rest: BeforeAfter.nullable() })

const Series = z.object({
  measure: Measure,
  points: z.array(z.object({ day: Day, audience: Figure, rest: Figure })),
})

const PeopleChanged = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), changed: z.number(), had: z.number(), audience: z.number() }),
  z.object({ available: z.literal(false), pending: z.number() }),
])

const Windows = z.object({
  start: Day,
  baseline: Range,
  baselineComplete: z.boolean(),
  chart: Range,
  shownThrough: Day.nullable(),
  dayIndex: z.number().nullable(),
  checkpoints: z.array(
    z.object({ day: CheckpointDay, date: Day, window: Range, early: z.boolean(), reached: z.boolean() }),
  ),
})

const Checkpoint = z.object({
  day: CheckpointDay,
  date: Day,
  early: z.boolean(),
  reached: z.boolean(),
  primary: Reading.nullable(),
  second: Reading.nullable(),
  targetMet: z.boolean().nullable(),
  avoidedUsdPerMonth: Figure,
  peopleChanged: PeopleChanged.nullable(),
})

const ResultBody: z.ZodType<CampaignResult> = z.object({
  computedThrough: Day,
  computedAt: z.string(),
  windows: Windows,
  audience: z.object({
    kind: z.enum(AUDIENCE_KINDS),
    id: z.string().nullable(),
    name: z.string(),
    members: z.number(),
    gone: z.literal(true).optional(),
  }),
  reference: z.object({ name: z.string(), members: z.number() }).nullable(),
  baseline: z.object({ primary: Pair, second: Pair.nullable() }),
  current: z.object({ window: Range, primary: Reading, second: Reading.nullable() }).nullable(),
  series: z.object({ primary: Series, second: Series.nullable() }),
  checkpoints: z.array(Checkpoint),
  remainingPotential: z
    .union([
      z.object({ range: z.object({ low: z.number(), high: z.number() }), leverDay: Day }),
      z.object({ notPriced: z.string(), leverDay: Day }),
    ])
    .nullable(),
  guardrail: z.object({
    window: Range.nullable(),
    activeDevelopersPerWeek: BeforeAfter,
    baselineDevelopers: Figure,
  }),
})

// why(invariant): the cache is jsonb a worker wrote; the views and the worker read it only through this contract, so a body that does not hold all of it is unknown on the page and due for refresh in the worker, never a throw and never zeros.
export function readResultBody(body: unknown): CampaignResult | null {
  const parsed = ResultBody.safeParse(body)
  return parsed.success ? parsed.data : null
}
