import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../../db/audit'
import type { ServerClock } from '../../../shared/reports/clock'
import { feedbackPictureHref, type FeedbackKind } from '../../../shared/schemas/feedback'
import { stopCountingAsNew } from '../notices'
import { lockFeedback, setIssue, setState } from '../store'
import type { FeedbackGithub, GithubIssue } from './client'
import { connect } from './connection'
import { GithubProblem, IssueLost } from './problem'
import { KIND_LABEL, commentBody, issueBody, issueMarker, issueTitle, messageMarker } from './text'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const FEEDBACK_ACTOR = 'feedback-github'
const LEASE = '3 minutes'
const AGAIN_AFTER = '2 minutes'

interface Claim extends Record<string, unknown> {
  number: number | null
  repository: string
  link_origin: string | null
  queued_at: string
  tries: number
}

// why(invariant): one statement takes the row for one sender at a time, longer than a run may last; the count is stored before GitHub is asked, so whoever comes after a cut-off try knows to look first. Only for the repository the client in hand writes to: when the setting changed since, the next run takes the row.
async function claim(db: Db, id: string, repository: string): Promise<Claim | null> {
  const [row] = [
    ...(await db.execute<Claim>(sql`
      UPDATE feedback_issue i
         SET busy_until = now() + ${LEASE}::interval, tries = i.tries + 1, problem = NULL
        FROM feedback_setting s
       WHERE s.issues AND lower(s.repository) = lower(${repository}) AND i.feedback_id = ${id}::uuid AND i.stopped IS NULL AND (i.busy_until IS NULL OR i.busy_until < now())
         AND (i.number IS NULL OR (lower(i.repository) = lower(s.repository) AND EXISTS (
               SELECT 1 FROM feedback_message m WHERE m.feedback_id = i.feedback_id AND m.to_github AND m.github_comment_id IS NULL)))
      RETURNING i.number, i.repository, i.link_origin, i.queued_at::text AS queued_at, i.tries`)),
  ]
  return row ?? null
}

async function done(db: Db, id: string): Promise<void> {
  await db.execute(sql`UPDATE feedback_issue SET busy_until = NULL, tries = 0, problem = NULL WHERE feedback_id = ${id}::uuid`)
}

async function later(db: Db, id: string, problem: string | null): Promise<void> {
  await db.execute(sql`
    UPDATE feedback_issue SET busy_until = now() + ${AGAIN_AFTER}::interval, problem = ${problem} WHERE feedback_id = ${id}::uuid`)
}

export async function stopIssue(db: Db, id: string, how: 'gone' | 'moved'): Promise<void> {
  await db.execute(sql`UPDATE feedback_issue SET stopped = ${how}, busy_until = NULL, problem = NULL WHERE feedback_id = ${id}::uuid`)
}

async function isStillThere(db: Db, id: string): Promise<boolean> {
  return (await db.execute(sql`SELECT 1 FROM feedback WHERE id = ${id}::uuid`)).length > 0
}

async function lookInEarlier(gh: FeedbackGithub, repository: string, marker: string, since: Date): Promise<GithubIssue | null> {
  try {
    const earlier = await connect({ ...gh.target, repository }, gh.deadlineMs, { onlyToLook: true })
    return await earlier.findIssue(marker, since)
  } catch (e) {
    // why(invariant): GitHub answered that the App cannot look there any more (removed, renamed, issues off), and it never will, so the feedback goes on to the new repository.
    if (e instanceof GithubProblem && e.code !== 'unreachable' && e.code !== 'rate-limited') return null
    throw e
  }
}

async function makeIssue(db: Db, gh: FeedbackGithub, id: string, c: Claim, clock: ServerClock): Promise<{ number: number; here: boolean } | null> {
  const [f] = [
    ...(await db.execute<{
      kind: FeedbackKind; text: string; sender: string; role: string; page_name: string; page_path: string; version: string; browser: string; has_picture: boolean
    }>(sql`
      SELECT f.kind, f.text, COALESCE(NULLIF(t.display_name, ''), t.email) AS sender, f.sender_role AS role, f.page_name, f.page_path,
             f.app_version AS version, f.browser, EXISTS (SELECT 1 FROM feedback_picture p WHERE p.feedback_id = f.id) AS has_picture
        FROM feedback f JOIN teammate t ON t.id = f.teammate_id WHERE f.id = ${id}::uuid`)),
  ]
  if (!f) return null
  const { repository } = gh.target
  const since = new Date(Date.parse(c.queued_at) - 5 * 60_000)
  const moved = c.repository.toLowerCase() !== repository.toLowerCase()
  const earlier = moved && c.tries > 1 ? await lookInEarlier(gh, c.repository, issueMarker(id), since) : null
  if (moved && !earlier) await db.execute(sql`UPDATE feedback_issue SET repository = ${repository} WHERE feedback_id = ${id}::uuid AND number IS NULL`)
  const known = earlier ?? (c.tries > 1 ? await gh.findIssue(issueMarker(id), since) : null)
  if (!known && !(await isStillThere(db, id))) return null
  const made: GithubIssue =
    known ??
    (await gh.createIssue({
      title: issueTitle(f.text),
      body: issueBody({
        id,
        kind: f.kind,
        text: f.text,
        sender: f.sender,
        role: f.role,
        pageName: f.page_name,
        pagePath: f.page_path,
        version: f.version,
        browser: f.browser,
        picture: !f.has_picture ? 'none' : c.link_origin === null ? 'no-address' : { url: `${c.link_origin}${feedbackPictureHref(id)}` },
      }),
      labels: ['feedback', KIND_LABEL[f.kind]],
    }))
  const url = `${earlier ? c.repository : repository}/issues/${made.number}`
  return db.transaction(async (tx) => {
    const now = await lockFeedback(tx, id)
    if (!now) return null
    const kept = await tx.execute(sql`
      UPDATE feedback_issue SET number = ${made.number}, seen_state = 'open', seen_at = ${made.created_at}::timestamptz, checked_at = now()
       WHERE feedback_id = ${id}::uuid AND number IS NULL RETURNING feedback_id`)
    if (kept.length === 0) return null
    await setIssue(tx, id, url)
    if (now.state === 'new') {
      await setState(tx, id, 'noted', clock)
      await stopCountingAsNew(tx, id)
    }
    await recordAuditEvent(tx, {
      eventType: 'feedback-issue-made',
      actorSystem: FEEDBACK_ACTOR,
      subjectKind: 'feedback',
      subjectId: id,
      payload: { url },
    })
    return { number: made.number, here: !earlier }
  })
}

interface Unsent extends Record<string, unknown> {
  id: string
  from_admin: boolean
  text: string
  created_at: string
}

async function nextUnsent(db: Db, id: string): Promise<Unsent | null> {
  const [m] = [
    ...(await db.execute<Unsent>(sql`
      SELECT id::text AS id, from_admin, text, created_at::text AS created_at FROM feedback_message
       WHERE feedback_id = ${id}::uuid AND to_github AND github_comment_id IS NULL ORDER BY seq LIMIT 1`)),
  ]
  return m ?? null
}

async function sendMessage(db: Db, gh: FeedbackGithub, id: string, number: number, m: Unsent, look: boolean, clock: ServerClock): Promise<void> {
  const known = look ? await gh.findComment(number, messageMarker(m.id), new Date(Date.parse(m.created_at) - 5 * 60_000)) : null
  if (!known && !(await isStillThere(db, id))) return
  const comment = known ?? (await gh.comment(number, commentBody({ id: m.id, fromAdmin: m.from_admin, text: m.text })))
  if (!(await isStillThere(db, id))) return
  const opened = m.from_admin ? null : await gh.reopen(number)
  await db.transaction(async (tx) => {
    const now = await lockFeedback(tx, id)
    if (!now) return
    await tx.execute(sql`UPDATE feedback_message SET github_comment_id = ${comment.id} WHERE id = ${m.id}::uuid`)
    if (!opened) return
    // why(invariant): what TokenScope just did is stored as seen, so reading back does not tell the sender about it; a change GitHub made after it, read meanwhile, stands.
    const [open] = [
      ...(await tx.execute<{ from_github: boolean }>(sql`
        UPDATE feedback_issue i SET seen_state = 'open', seen_at = ${opened.updated_at}::timestamptz
          FROM feedback f
         WHERE i.feedback_id = ${id}::uuid AND f.id = i.feedback_id AND (i.seen_at IS NULL OR i.seen_at <= ${opened.updated_at}::timestamptz)
        RETURNING COALESCE(i.state_from_github_at = f.state_set_at, false) AS from_github`)),
    ]
    // why(invariant): a closing from before our reopening may have been read since the sender wrote, and is over now; a state an admin chose is not.
    if (open && (now.state === 'new' || open.from_github)) {
      await setState(tx, id, 'noted', clock)
      await stopCountingAsNew(tx, id)
    }
  })
}

export async function sendOne(db: Db, gh: FeedbackGithub, id: string, clock: ServerClock): Promise<number> {
  const c = await claim(db, id, gh.target.repository)
  if (!c) return 0
  let sent = 0
  try {
    let number = c.number
    if (number === null) {
      const made = await makeIssue(db, gh, id, c, clock)
      if (made === null) return 0
      sent++
      number = made.number
      if (!made.here) {
        await done(db, id)
        return sent
      }
    }
    for (let m = await nextUnsent(db, id); m; m = await nextUnsent(db, id)) {
      await sendMessage(db, gh, id, number, m, c.tries > 1, clock)
      sent++
    }
    await done(db, id)
    return sent
  } catch (e) {
    if (e instanceof IssueLost) {
      await stopIssue(db, id, e.how)
      return sent
    }
    await later(db, id, e instanceof GithubProblem ? e.code : null)
    if (e instanceof GithubProblem && e.code === 'item-refused') return sent
    throw e
  }
}
