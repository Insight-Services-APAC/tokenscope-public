import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import * as schema from '../../drizzle/schema'
import { advisoryXactLock } from '../db/advisory-lock'
import type { ServerClock } from '../../shared/reports/clock'
import {
  FEEDBACK_PER_DAY,
  adminFeedbackHref,
  type AdminFeedbackDetail,
  type AdminFeedbackList,
  type FeedbackCreateInput,
  type FeedbackKind,
  type FeedbackMessage,
  type FeedbackState,
  type MyFeedback,
} from '../../shared/schemas/feedback'
import { feedbackName } from './wording'
import { issueDraft } from './issue'
import { feedbackSettings } from './settings'
import { problemSentence } from './github/problem'
import { byHandRefusal, githubTrouble, type IssueRow } from './github/queue'

type Db = PostgresJsDatabase<Record<string, unknown>>

interface FeedbackRow extends Record<string, unknown> {
  id: string
  teammate_id: string
  sender: string
  kind: FeedbackKind
  text: string
  state: FeedbackState
  page_path: string
  page_name: string
  sender_role: string
  app_version: string
  browser: string
  issue_url: string | null
  issue: (IssueRow & { stopped: 'gone' | 'moved' | null; here: boolean; unsent: boolean; connection: string | null }) | null
  created_at: string
  has_picture: boolean
}

const NEWEST_FIRST = sql`f.created_at DESC, f.id`
const iso = (raw: string): string => new Date(raw).toISOString()

async function rowsWhere(db: Db, where: SQL, tail: SQL = sql`ORDER BY ${NEWEST_FIRST}`): Promise<FeedbackRow[]> {
  return [
    ...(await db.execute<FeedbackRow>(sql`
      SELECT f.id::text AS id, f.teammate_id::text AS teammate_id, COALESCE(NULLIF(t.display_name, ''), t.email) AS sender,
             f.kind, f.text, f.state, f.page_path, f.page_name, f.sender_role, f.app_version, f.browser, f.issue_url,
             f.created_at::text AS created_at,
             (SELECT jsonb_build_object('number', i.number, 'stopped', i.stopped, 'here', i.number IS NULL OR lower(s.repository) = lower(i.repository),
                                        'tries', i.tries, 'problem', i.problem, 'connection', g.problem, 'unsent', EXISTS (
                         SELECT 1 FROM feedback_message m WHERE m.feedback_id = f.id AND m.to_github AND m.github_comment_id IS NULL))
                FROM feedback_issue i LEFT JOIN feedback_setting s ON true LEFT JOIN feedback_github g ON g.repository = s.repository
               WHERE i.feedback_id = f.id) AS issue,
             EXISTS (SELECT 1 FROM feedback_picture p WHERE p.feedback_id = f.id) AS has_picture
        FROM feedback f JOIN teammate t ON t.id = f.teammate_id
       WHERE ${where} ${tail}`)),
  ]
}

async function messagesOf(db: Db, ids: string[], senderIs: 'me' | 'sender'): Promise<Map<string, FeedbackMessage[]>> {
  const by = new Map<string, FeedbackMessage[]>(ids.map((id) => [id, []]))
  if (ids.length === 0) return by
  const rows = await db.execute<{ id: string; feedback_id: string; from_admin: boolean; author: string | null; login: string | null; text: string; at: string }>(sql`
    SELECT m.id::text AS id, m.feedback_id::text AS feedback_id, m.from_admin, m.text, m.github_login AS login, m.created_at::text AS at,
           COALESCE(NULLIF(t.display_name, ''), t.email) AS author
      FROM feedback_message m LEFT JOIN teammate t ON t.id = m.author_teammate_id
     WHERE m.feedback_id = ANY(${sql.param(ids)}::uuid[])
     ORDER BY m.seq`)
  for (const r of rows) {
    by.get(r.feedback_id)!.push({
      id: r.id,
      from: r.from_admin ? 'admin' : senderIs,
      author: r.author ?? (r.login === null ? 'An admin' : `${r.login} in GitHub`),
      text: r.text,
      at: iso(r.at),
    })
  }
  return by
}

export async function myFeedback(db: Db, teammateId: string, id?: string): Promise<MyFeedback[]> {
  const one = id === undefined ? sql`` : sql` AND f.id = ${id}::uuid`
  const rows = await rowsWhere(db, sql`f.teammate_id = ${teammateId}::uuid${one}`)
  const messages = await messagesOf(db, rows.map((r) => r.id), 'me')
  return rows.map((r) => ({
    id: r.id,
    name: feedbackName(r.text),
    kind: r.kind,
    text: r.text,
    state: r.state,
    page_name: r.page_name,
    created_at: iso(r.created_at),
    has_picture: r.has_picture,
    has_issue: r.issue_url !== null,
    messages: messages.get(r.id)!,
  }))
}

export async function leftToday(db: Db, teammateId: string, clock: ServerClock): Promise<number> {
  const [row] = [
    ...(await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM feedback
       WHERE teammate_id = ${teammateId}::uuid AND created_at >= ${`${clock.today}T00:00:00Z`}::timestamptz`)),
  ]
  return Math.max(0, FEEDBACK_PER_DAY - (row?.n ?? 0))
}

export interface SentWith {
  role: string
  version: string
  browser: string
  picture: Buffer | null
}

export async function createFeedback(
  tx: Db,
  teammateId: string,
  input: FeedbackCreateInput,
  sentWith: SentWith,
  clock: ServerClock,
): Promise<string | null> {
  await tx.execute(advisoryXactLock('feedbackDay', teammateId))
  if ((await leftToday(tx, teammateId, clock)) === 0) return null
  const now = new Date(clock.now)
  const [row] = await tx
    .insert(schema.feedback)
    .values({
      teammateId,
      kind: input.kind,
      text: input.text,
      pagePath: input.page_path,
      pageName: input.page_name,
      senderRole: sentWith.role,
      appVersion: sentWith.version,
      browser: sentWith.browser,
      stateSetAt: now,
      createdAt: now,
    })
    .returning({ id: schema.feedback.id })
  if (input.picture && sentWith.picture) {
    await tx.insert(schema.feedbackPicture).values({ feedbackId: row!.id, type: input.picture.type, bytes: sentWith.picture })
  }
  return row!.id
}

export interface LockedFeedback extends Record<string, unknown> {
  id: string
  teammate_id: string
  kind: FeedbackKind
  text: string
  state: FeedbackState
  issue_url: string | null
}

export async function lockFeedback(tx: Db, id: string, ownedBy?: string): Promise<LockedFeedback | null> {
  const own = ownedBy === undefined ? sql`` : sql` AND teammate_id = ${ownedBy}::uuid`
  const [row] = [
    ...(await tx.execute<LockedFeedback>(sql`
      SELECT id::text AS id, teammate_id::text AS teammate_id, kind, text, state, issue_url
        FROM feedback WHERE id = ${id}::uuid${own} FOR UPDATE`)),
  ]
  return row ?? null
}

export async function addMessage(
  tx: Db,
  feedbackId: string,
  m: { author: string; fromAdmin: boolean; text: string; toGithub: boolean },
  clock: ServerClock,
): Promise<void> {
  await tx.insert(schema.feedbackMessage).values({
    feedbackId,
    authorTeammateId: m.author,
    fromAdmin: m.fromAdmin,
    text: m.text,
    toGithub: m.toGithub,
    createdAt: new Date(clock.now),
  })
}

export async function setState(tx: Db, id: string, state: FeedbackState, clock: ServerClock): Promise<void> {
  await tx.execute(sql`UPDATE feedback SET state = ${state}, state_set_at = ${clock.now}::timestamptz WHERE id = ${id}::uuid`)
}

export async function setIssue(tx: Db, id: string, url: string | null): Promise<void> {
  await tx.execute(sql`UPDATE feedback SET issue_url = ${url} WHERE id = ${id}::uuid`)
}

export async function pictureOf(db: Db, id: string): Promise<{ type: string; bytes: Buffer } | null> {
  const [row] = [
    ...(await db.execute<{ type: string; bytes: Buffer }>(sql`
      SELECT type, bytes FROM feedback_picture WHERE feedback_id = ${id}::uuid`)),
  ]
  return row ?? null
}

export async function pictureSharedByLink(db: Db, id: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 FROM feedback_issue i JOIN feedback_setting s ON s.issues WHERE i.feedback_id = ${id}::uuid`)
  return rows.length > 0
}

const STATE_FILTER: Record<'all' | 'new' | 'noted' | 'closed', SQL> = {
  all: sql`TRUE`,
  new: sql`f.state = 'new'`,
  noted: sql`f.state = 'noted'`,
  closed: sql`f.state IN ('fixed', 'not-planned')`,
}

export async function adminFeedbackList(
  db: Db,
  q: { state: keyof typeof STATE_FILTER; limit: number; offset: number },
): Promise<AdminFeedbackList> {
  const where = STATE_FILTER[q.state]
  const rows = await rowsWhere(db, where, sql`ORDER BY (f.state = 'new') DESC, ${NEWEST_FIRST} LIMIT ${q.limit} OFFSET ${q.offset}`)
  const [counts] = [
    ...(await db.execute<{ total: number; fresh: number }>(sql`
      SELECT count(*) FILTER (WHERE ${where})::int AS total, count(*) FILTER (WHERE f.state = 'new')::int AS fresh FROM feedback f`)),
  ]
  return {
    items: rows.map((r) => adminRow(r)),
    total: counts!.total,
    new_count: counts!.fresh,
    github: await githubTrouble(db),
  }
}

function adminRow(r: FeedbackRow) {
  return {
    id: r.id,
    name: feedbackName(r.text),
    kind: r.kind,
    sender: r.sender,
    page_name: r.page_name,
    created_at: iso(r.created_at),
    state: r.state,
    has_picture: r.has_picture,
  }
}

const NOTHING_MORE = 'Nothing more goes there, and nothing comes back.'

function issueNote(issue: FeedbackRow['issue'], issuesOn: boolean): string | null {
  if (issue === null) return null
  if (!issuesOn) return issue.number === null ? byHandRefusal(false, issue) : null
  if (issue.stopped === 'gone') return `The issue was deleted in GitHub. ${NOTHING_MORE}`
  if (issue.stopped === 'moved') return `The issue was moved to another repository in GitHub. ${NOTHING_MORE}`
  if (!issue.here) return `The issue is in an earlier repository. ${NOTHING_MORE}`
  const problem = issue.connection ?? issue.problem
  const why = problem === null ? '' : ` ${problemSentence(problem)}`
  if (issue.number === null) return `The issue is not made yet. TokenScope tries again every 15 minutes.${why}`
  return !issue.unsent ? null : `A message is not in GitHub yet. TokenScope tries again every 15 minutes.${why}`
}

export async function adminFeedbackDetail(db: Db, id: string, origin: string): Promise<AdminFeedbackDetail | null> {
  const [r] = await rowsWhere(db, sql`f.id = ${id}::uuid`)
  if (!r) return null
  const { repository, issues } = await feedbackSettings(db)
  const messages = await messagesOf(db, [id], 'sender')
  const byHand = byHandRefusal(issues, r.issue) === null
  return {
    ...adminRow(r),
    text: r.text,
    sender_role: r.sender_role,
    page_path: r.page_path,
    app_version: r.app_version,
    browser: r.browser,
    messages: messages.get(r.id)!,
    issue_url: r.issue_url,
    issue_by_hand: byHand,
    issue_note: issueNote(r.issue, issues),
    issue_draft:
      repository === null || !byHand
        ? null
        : issueDraft(repository, {
            kind: r.kind,
            text: r.text,
            pageName: r.page_name,
            pagePath: r.page_path,
            appVersion: r.app_version,
            senderName: r.sender,
            adminUrl: `${origin}${adminFeedbackHref(r.id)}`,
          }),
  }
}
