import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { getWorkerDb } from '../../db/worker-db'
import { resolveServerClock, type ServerClock } from '../../../shared/reports/clock'
import { feedbackSettings } from '../settings'
import type { FeedbackGithub } from './client'
import { connect, forgetConnection } from './connection'
import { GithubProblem, OutOfTime } from './problem'
import { reportTrouble, startReading, waitingIds } from './queue'
import { readBack } from './read'
import { sendOne } from './send'

type Db = PostgresJsDatabase<Record<string, unknown>>

const RUN_MS = 45_000
const SEND_AT_ONCE = 20

export interface FeedbackGithubResult {
  feedbackGithub: string
  feedbackToGithub: number
  feedbackFromGithub: number
}

async function whileConnected(db: Db, now: string, work: (gh: FeedbackGithub, repository: string) => Promise<void>): Promise<string> {
  const settings = await feedbackSettings(db)
  if (!settings.issues || settings.repository === null) return 'off'
  const { repository } = settings
  const [state] = [
    ...(await db.execute<{ waiting: boolean }>(sql`
      SELECT COALESCE(wait_until > now(), false) AS waiting FROM feedback_github WHERE repository = ${repository}`)),
  ]
  if (state?.waiting) return 'rate-limited'
  if (!state) await startReading(db, repository, now)
  try {
    await work(await connect(settings, Date.now() + RUN_MS), repository)
    await db.execute(sql`UPDATE feedback_github SET problem = NULL, problem_since = NULL, wait_until = NULL WHERE repository = ${repository}`)
    return 'ok'
  } catch (e) {
    if (e instanceof OutOfTime) return 'out-of-time'
    if (!(e instanceof GithubProblem)) throw e
    if (e.code === 'rate-limited') {
      await db.execute(sql`UPDATE feedback_github SET wait_until = ${e.waitUntil?.toISOString() ?? null}::timestamptz WHERE repository = ${repository}`)
      return e.code
    }
    forgetConnection()
    await db.execute(sql`
      UPDATE feedback_github SET problem = ${e.code}, problem_since = COALESCE(problem_since, now()) WHERE repository = ${repository}`)
    return e.code
  }
}

export async function runFeedbackGithub(db: Db, clock: ServerClock = resolveServerClock(new Date())): Promise<FeedbackGithubResult> {
  const result: FeedbackGithubResult = { feedbackGithub: 'off', feedbackToGithub: 0, feedbackFromGithub: 0 }
  try {
    result.feedbackGithub = await whileConnected(db, clock.now, async (gh, repository) => {
      for (const id of await waitingIds(db, repository, SEND_AT_ONCE)) result.feedbackToGithub += await sendOne(db, gh, id, clock)
      result.feedbackFromGithub = await readBack(db, gh, repository, clock)
    })
    await reportTrouble(db)
  } catch (e) {
    // why(security): a database error carries the values it was given, feedback text among them, so only its name is written; the alert emails of the same job go on.
    consola.error('[feedback-github] the run stopped:', e instanceof Error ? e.name : 'unknown')
    result.feedbackGithub = 'failed'
  }
  return result
}

// why(invariant): called after the request's transaction and never awaited by it, so the person's answer does not wait for GitHub; what fails here the 15-minute job does again.
export function sendSoon(feedbackId: string): void {
  void (async () => {
    const db: Db = await getWorkerDb()
    const clock = resolveServerClock(new Date())
    const how = await whileConnected(db, clock.now, async (gh) => {
      await sendOne(db, gh, feedbackId, clock)
    })
    if (how !== 'ok' && how !== 'off') consola.warn('[feedback-github] not sent yet:', how)
  })().catch((e: unknown) => consola.error('[feedback-github] not sent yet:', e instanceof Error ? e.name : 'unknown'))
}
