import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { resolveServerClock } from '../../shared/reports/clock'
import { copilotInputCorrectFrom, EVERY_DAY } from '../usage/copilot-fresh-input'
import { runPracticeDays, type PracticeRunResult } from './practice-store'
import { countPending, FINOPS_RUN_BUDGET_MS, leverWindow, runFinopsLevers, type FinopsLeversResult } from './snapshot'

// why(invariant): a person's savings snapshot is stored once and never worked out again, so after an upgrade it waits until its 28 days hold corrected Copilot counts; a campaign compares older days too, so it waits for all of them.
// why(invariant): the practice days take the time the savings snapshot left, never more, and stay outside runFinopsLevers because the demo runs that one with past clocks.
export async function runFinopsNightly(db: PostgresJsDatabase<typeof schema>): Promise<FinopsLeversResult & PracticeRunResult> {
  const deadline = Date.now() + FINOPS_RUN_BUDGET_MS
  const now = new Date()
  const clock = resolveServerClock(now)
  const leverDay = clock.settledThrough
  const correctFrom = await copilotInputCorrectFrom(db)
  const levers =
    correctFrom !== null && leverWindow(leverDay).firstDay >= correctFrom
      ? await runFinopsLevers(db, { now, campaigns: correctFrom === EVERY_DAY })
      : { leverDay, people: 0, projectRows: 0, peopleFailed: 0, remaining: await countPending(db, leverDay), campaignsRefreshed: 0, campaignPeopleSnapshotted: 0, partsFailed: 0 }
  const days = await runPracticeDays(db, clock, deadline)
  // why(invariant): a failed part is counted once, so the alert for a job that keeps failing in part sees a Practice day too.
  return {
    ...levers,
    ...days,
    ...(days.practiceDaysFailed > 0
      ? { partsFailed: levers.partsFailed + 1, firstPartFailure: levers.firstPartFailure ?? `Practice days that failed: ${days.practiceDaysFailed}` }
      : {}),
  }
}
