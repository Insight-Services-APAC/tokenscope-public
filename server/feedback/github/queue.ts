import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { FeedbackGithubTrouble } from '../../../shared/schemas/feedback'
import { clearCondition, reportCondition } from '../../alerts'
import { problemSentence } from './problem'

type Db = PostgresJsDatabase<Record<string, unknown>>

const TROUBLE_AFTER = '1 hour'

export async function queueIssue(tx: Db, feedbackId: string, repository: string, linkOrigin: string | null, now: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO feedback_issue (feedback_id, repository, link_origin, queued_at)
    VALUES (${feedbackId}::uuid, ${repository}, ${linkOrigin}, ${now}::timestamptz)`)
}

// why(invariant): only feedback sent while issues are made by themselves goes to GitHub; who sent earlier was told that only admins read it.
export async function goesToGithub(tx: Db, feedbackId: string): Promise<boolean> {
  const rows = await tx.execute(sql`
    SELECT 1 FROM feedback_issue i JOIN feedback_setting s ON s.issues
     WHERE i.feedback_id = ${feedbackId}::uuid AND i.stopped IS NULL
       AND (i.number IS NULL OR lower(i.repository) = lower(s.repository))`)
  return rows.length > 0
}

export async function startReading(tx: Db, repository: string, now: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO feedback_github (repository, issues_read_to, comments_read_to)
    VALUES (${repository}, ${now}::timestamptz, ${now}::timestamptz)
    ON CONFLICT (repository) DO UPDATE SET problem = NULL, problem_since = NULL, wait_until = NULL`)
}

export async function waitingIds(db: Db, repository: string, limit: number): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    SELECT i.feedback_id::text AS id FROM feedback_issue i
     WHERE i.stopped IS NULL AND (i.busy_until IS NULL OR i.busy_until < now())
       AND (i.number IS NULL OR (lower(i.repository) = lower(${repository}) AND EXISTS (
             SELECT 1 FROM feedback_message m WHERE m.feedback_id = i.feedback_id AND m.to_github AND m.github_comment_id IS NULL)))
     ORDER BY i.busy_until NULLS FIRST, i.queued_at LIMIT ${limit}`)
  return [...rows].map((r) => r.id)
}

export async function githubTrouble(db: Db): Promise<FeedbackGithubTrouble | null> {
  const [r] = [
    ...(await db.execute<{ waiting: number; problem: string | null; item: string | null; paused: boolean; broken: boolean }>(sql`
      WITH late AS (
        SELECT i.feedback_id, i.problem FROM feedback_issue i JOIN feedback_setting s ON s.issues
         WHERE i.stopped IS NULL
           AND ((i.number IS NULL AND i.queued_at < now() - ${TROUBLE_AFTER}::interval)
             OR (lower(i.repository) = lower(s.repository) AND EXISTS (
                  SELECT 1 FROM feedback_message m WHERE m.feedback_id = i.feedback_id AND m.to_github
                     AND m.github_comment_id IS NULL AND m.created_at < now() - ${TROUBLE_AFTER}::interval))))
      SELECT (SELECT count(*)::int FROM late) AS waiting, (SELECT max(problem) FROM late) AS item, g.problem,
             COALESCE(g.wait_until > now(), false) AS paused,
             COALESCE(g.problem = 'public' OR g.problem_since < now() - ${TROUBLE_AFTER}::interval, false) AS broken
        FROM feedback_setting s LEFT JOIN feedback_github g ON g.repository = s.repository
       WHERE s.issues`)),
  ]
  if (!r || (r.waiting === 0 && !r.broken)) return null
  return { waiting: r.waiting, reason: problemSentence(r.problem ?? r.item ?? (r.paused ? 'rate-limited' : 'unreachable')) }
}

export async function reportTrouble(db: Db): Promise<void> {
  const trouble = await githubTrouble(db)
  if (trouble === null) {
    await clearCondition(db, 'feedback-github', 'connection')
    return
  }
  const waits = trouble.waiting === 0 ? '' : ` ${trouble.waiting} ${trouble.waiting === 1 ? 'piece of feedback waits' : 'pieces of feedback wait'}.`
  await reportCondition(db, 'feedback-github', { key: 'connection' }, {
    line: `Feedback can't reach GitHub. ${trouble.reason}${waits}`,
    href: '/admin/policies/feedback',
  })
}

export interface IssueRow {
  number: number | null
  tries: number
  problem: string | null
}

// why(invariant): the one rule for linking, unlinking and making an issue by hand, for the screen and the route. A row that was tried may have its issue in GitHub already, unless GitHub refused the text.
export function byHandRefusal(issuesOn: boolean, row: IssueRow | null): string | null {
  if (issuesOn) return 'TokenScope makes the GitHub issues by itself.'
  if (row === null) return null
  if (row.number !== null) return 'TokenScope made this issue, so its address stays.'
  if (row.tries === 0 || row.problem === 'item-refused') return null
  return 'TokenScope may have made an issue for this already. Try again in a few minutes. If this message stays, turn on "Make an issue for every piece of feedback" again, so that TokenScope can look in GitHub.'
}

export async function lockIssueRow(tx: Db, feedbackId: string): Promise<IssueRow | null> {
  const [row] = [
    ...(await tx.execute<IssueRow & Record<string, unknown>>(sql`
      SELECT number, tries, problem FROM feedback_issue WHERE feedback_id = ${feedbackId}::uuid FOR UPDATE`)),
  ]
  return row ?? null
}

export async function giveUpIssue(tx: Db, feedbackId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM feedback_issue WHERE feedback_id = ${feedbackId}::uuid`)
}
