import { describe, expect, it } from 'vitest'
import { incompleteDaysMessage } from '../../../server/workers/reconciliation-backfill'

const TAIL = 'The usage it left out is unchanged in TokenScope; request the backfill again'

describe('the message of a backfill that GitHub did not return whole', () => {
  it('names one day', () => {
    expect(incompleteDaysMessage(['2026-12-10'], 4)).toBe(`GitHub did not return 1 day whole: 2026-12-10. ${TAIL}`)
  })

  it('names every day, a run of days as from and to, across a month end', () => {
    expect(incompleteDaysMessage(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-05', '2026-12-10', '2026-12-11'], 9)).toBe(
      `GitHub did not return 6 days whole: 2026-11-29 to 2026-12-01, 2026-12-05, 2026-12-10 to 2026-12-11. ${TAIL}`,
    )
  })

  it('with a count and no days it says the count, and invents no day', () => {
    expect(incompleteDaysMessage([], 2)).toBe(`GitHub did not return 2 login-day(s) whole. ${TAIL}`)
  })
})
