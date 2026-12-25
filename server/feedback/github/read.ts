import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../../db/audit'
import type { ServerClock } from '../../../shared/reports/clock'
import type { FeedbackState } from '../../../shared/schemas/feedback'
import { stopCountingAsNew, tellSender } from '../notices'
import { lockFeedback, setState } from '../store'
import type { FeedbackGithub, GithubComment, GithubIssue } from './client'
import { IssueLost } from './problem'
import { FEEDBACK_ACTOR, stopIssue } from './send'
import { replyIn } from './text'

type Db = PostgresJsDatabase<Record<string, unknown>>

const MAX_PAGES = 5
const OVERLAP_MS = 2 * 60_000
const CHECK_AT_ONCE = 10
type SeenState = 'open' | 'fixed' | 'not-planned'

export type Answered = Map<string, string>

// why(invariant): each next page is asked by the last change seen, not by its number: a row that changes meanwhile moves to the end and would shift another one past a numbered page.
async function follow<T extends { updated_at: string }>(
  from: Date,
  pageSize: number,
  read: (since: Date, page: number) => Promise<T[]>,
  each: (row: T) => Promise<void>,
  readTo: (at: string) => Promise<void>,
): Promise<void> {
  let since = new Date(from.getTime() - OVERLAP_MS)
  let page = 1
  for (let n = 0; n < MAX_PAGES; n++) {
    const rows = await read(since, page)
    for (const row of rows) await each(row)
    const last = rows.at(-1)?.updated_at
    if (last === undefined) return
    await readTo(last)
    if (rows.length < pageSize) return
    if (Date.parse(last) > since.getTime()) [since, page] = [new Date(last), 1]
    else page++
  }
}

async function feedbackOfIssue(db: Db, repository: string, number: number): Promise<{ id: string; seen_state: SeenState; seen_at: string | null } | null> {
  const [row] = [
    ...(await db.execute<{ id: string; seen_state: SeenState; seen_at: string | null }>(sql`
      SELECT feedback_id::text AS id, seen_state, seen_at::text AS seen_at FROM feedback_issue
       WHERE number = ${number} AND lower(repository) = lower(${repository}) AND stopped IS NULL`)),
  ]
  return row ?? null
}

// why(security): an app cannot write to the sender, also when it writes as a person.
export function answerIn(c: GithubComment): { login: string; text: string } | null {
  if (c.user?.type !== 'User' || c.performed_via_github_app) return null
  const text = replyIn(c.body)
  return text === null ? null : { login: c.user.login, text }
}

async function takeAnswer(db: Db, gh: FeedbackGithub, repository: string, c: GithubComment, answered: Answered, clock: ServerClock): Promise<boolean> {
  const answer = answerIn(c)
  const number = Number(/\/issues\/(\d+)$/.exec(c.issue_url)?.[1] ?? NaN)
  if (!answer || !Number.isInteger(number)) return false
  const found = await feedbackOfIssue(db, repository, number)
  // why(invariant): a lookup that fails throws before the reading place moves on, so the next run reads this comment again.
  if (!found || !(await gh.hasAccess(answer.login))) return false
  return db.transaction(async (tx) => {
    const f = await lockFeedback(tx, found.id)
    if (!f) return false
    const added = await tx.execute(sql`
      INSERT INTO feedback_message (feedback_id, from_admin, text, github_comment_id, github_login, created_at)
      VALUES (${f.id}::uuid, true, ${answer.text}, ${c.id}, ${answer.login}, ${clock.now}::timestamptz)
      ON CONFLICT (github_comment_id) WHERE github_comment_id IS NOT NULL DO NOTHING RETURNING id`)
    if (added.length === 0) return false
    await recordAuditEvent(tx, {
      eventType: 'feedback-github-answer',
      actorSystem: FEEDBACK_ACTOR,
      subjectKind: 'feedback',
      subjectId: f.id,
      payload: { login: answer.login },
    })
    await tellSender(tx, { id: f.id, senderId: f.teammate_id, text: f.text }, { by: answer.login, answer: answer.text, state: null })
    answered.set(f.id, answer.text)
    return true
  })
}

const stateOf = (i: GithubIssue): SeenState =>
  i.state === 'open' ? 'open' : i.state_reason === 'not_planned' || i.state_reason === 'duplicate' ? 'not-planned' : 'fixed'

const FEEDBACK_STATE_OF: Record<SeenState, FeedbackState> = { open: 'noted', fixed: 'fixed', 'not-planned': 'not-planned' }

const isNews = (seen: { seen_state: SeenState; seen_at: string | null }, i: GithubIssue): boolean =>
  seen.seen_state !== stateOf(i) && (seen.seen_at === null || Date.parse(i.updated_at) >= Date.parse(seen.seen_at))

async function takeState(db: Db, gh: FeedbackGithub, repository: string, listed: GithubIssue, answered: Answered, clock: ServerClock): Promise<boolean> {
  if (listed.pull_request) return false
  const found = await feedbackOfIssue(db, repository, listed.number)
  if (!found) return false
  let i = listed
  let login: string | null
  try {
    // why(provider): GitHub's times have whole seconds, so a list read just before our own reopening looks as new as it; a second look, taken after what we stored, settles it.
    if (found.seen_at !== null && Date.parse(i.updated_at) === Date.parse(found.seen_at) && stateOf(i) !== found.seen_state) i = await gh.issue(i.number)
    if (!isNews(found, i)) return false
    login = await gh.whoSetState(i.number)
  } catch (e) {
    if (!(e instanceof IssueLost)) throw e
    await stopIssue(db, found.id, e.how)
    return false
  }
  const now = stateOf(i)
  return db.transaction(async (tx) => {
    const f = await lockFeedback(tx, found.id)
    const seen = f && (await feedbackOfIssue(tx, repository, i.number))
    // why(invariant): somebody wrote the row since it was read above, us reopening the issue for instance, so what is in hand is old; GitHub lists that change again.
    if (!seen || seen.seen_state !== found.seen_state || seen.seen_at !== found.seen_at) return false
    await tx.execute(sql`UPDATE feedback_issue SET seen_state = ${now}, seen_at = ${i.updated_at}::timestamptz WHERE feedback_id = ${f.id}::uuid`)
    const state = FEEDBACK_STATE_OF[now]
    if (f.state === state) return false
    await setState(tx, f.id, state, clock)
    await tx.execute(sql`UPDATE feedback_issue SET state_from_github_at = ${clock.now}::timestamptz WHERE feedback_id = ${f.id}::uuid`)
    await stopCountingAsNew(tx, f.id)
    await recordAuditEvent(tx, {
      eventType: 'feedback-github-state',
      actorSystem: FEEDBACK_ACTOR,
      subjectKind: 'feedback',
      subjectId: f.id,
      payload: { from: f.state, to: state, login },
    })
    // why(invariant): one feedback has one notice, so a state read just after an answer carries that answer along.
    await tellSender(tx, { id: f.id, senderId: f.teammate_id, text: f.text }, { by: login ?? 'GitHub', answer: answered.get(f.id) ?? null, state })
    return true
  })
}

export async function readBack(db: Db, gh: FeedbackGithub, repository: string, clock: ServerClock): Promise<number> {
  const [at] = [
    ...(await db.execute<{ issues: string; comments: string }>(sql`
      SELECT issues_read_to::text AS issues, comments_read_to::text AS comments FROM feedback_github WHERE repository = ${repository}`)),
  ]
  if (!at) return 0
  let news = 0
  const count = (taken: boolean) => {
    if (taken) news++
  }
  const answered: Answered = new Map()
  await follow(
    new Date(at.comments),
    gh.pageSize,
    gh.commentsSince,
    async (c) => count(await takeAnswer(db, gh, repository, c, answered, clock)),
    async (to) => {
      await db.execute(sql`UPDATE feedback_github SET comments_read_to = GREATEST(comments_read_to, ${to}::timestamptz) WHERE repository = ${repository}`)
    },
  )
  await follow(
    new Date(at.issues),
    gh.pageSize,
    gh.issuesSince,
    async (i) => count(await takeState(db, gh, repository, i, answered, clock)),
    async (to) => {
      await db.execute(sql`UPDATE feedback_github SET issues_read_to = GREATEST(issues_read_to, ${to}::timestamptz) WHERE repository = ${repository}`)
    },
  )

  // why(provider): a deleted or transferred issue leaves the repository's list without a word, so each one is asked for by its number once a day.
  const old = await db.execute<{ id: string; number: number }>(sql`
    SELECT feedback_id::text AS id, number FROM feedback_issue
     WHERE number IS NOT NULL AND stopped IS NULL AND lower(repository) = lower(${repository})
       AND (checked_at IS NULL OR checked_at < now() - interval '1 day')
     ORDER BY checked_at NULLS FIRST LIMIT ${CHECK_AT_ONCE}`)
  for (const row of old) {
    try {
      count(await takeState(db, gh, repository, await gh.issue(row.number), answered, clock))
      await db.execute(sql`UPDATE feedback_issue SET checked_at = now() WHERE feedback_id = ${row.id}::uuid`)
    } catch (e) {
      if (!(e instanceof IssueLost)) throw e
      await stopIssue(db, row.id, e.how)
    }
  }
  return news
}
