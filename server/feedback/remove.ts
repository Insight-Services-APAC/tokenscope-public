import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { FEEDBACK_KEEP_DAYS } from '../../shared/schemas/feedback'
import { forgetNotice, stopCountingAsNew } from './notices'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface RemovedFeedback extends Record<string, unknown> {
  id: string
  teammate_id: string
  state: string
}

// why(invariant): every way feedback goes ends here, so its Inbox notice and its place in the admins' count go with it.
export async function removeFeedback(tx: Db, where: SQL): Promise<RemovedFeedback[]> {
  const rows = [
    ...(await tx.execute<RemovedFeedback>(sql`
      SELECT f.id::text AS id, f.teammate_id::text AS teammate_id, f.state FROM feedback f WHERE ${where}
       ORDER BY f.teammate_id, f.id FOR UPDATE`)),
  ]
  for (const f of rows) {
    await forgetNotice(tx, f.id, f.teammate_id)
    await stopCountingAsNew(tx, f.id)
  }
  if (rows.length > 0) await tx.execute(sql`DELETE FROM feedback WHERE id = ANY(${sql.param(rows.map((f) => f.id))}::uuid[])`)
  return rows
}

export async function removeFeedbackOfPeople(tx: Db, teammateIds: string[]): Promise<void> {
  const people = sql`ANY(${sql.param(teammateIds)}::uuid[])`
  await removeFeedback(tx, sql`f.teammate_id = ${people}`)
  await tx.execute(sql`DELETE FROM feedback_message WHERE author_teammate_id = ${people}`)
}

export async function purgeFeedback(db: Db, now: Date): Promise<{ pictures: number; feedback: number }> {
  const cutoff = new Date(now.getTime() - FEEDBACK_KEEP_DAYS * 86_400_000).toISOString()
  return db.transaction(async (tx) => {
    const closed = await removeFeedback(tx, sql`f.state IN ('fixed', 'not-planned') AND f.state_set_at <= ${cutoff}::timestamptz`)
    const pictures = await tx.execute(sql`
      DELETE FROM feedback_picture p USING feedback f
       WHERE f.id = p.feedback_id AND f.created_at <= ${cutoff}::timestamptz
      RETURNING p.feedback_id`)
    const counts = { pictures: pictures.length, feedback: closed.length }
    if (counts.pictures > 0 || counts.feedback > 0) {
      await recordAuditEvent(tx, {
        eventType: 'feedback-purged',
        actorTeammateId: null,
        actorSystem: 'soft-purge',
        subjectKind: 'system',
        subjectId: null,
        payload: { ...counts, cutoff },
      })
    }
    return counts
  })
}
