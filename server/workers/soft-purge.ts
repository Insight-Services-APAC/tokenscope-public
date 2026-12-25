import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { purgeFeedback } from '../feedback/remove'
import { runPersonalFieldRemoval, type PersonalRemovalRun } from '../identity/personal-removal'

const PURGE_AFTER_DAYS = 365

export interface SoftPurgeResult {
  purgedSessionIds: string[]
  feedbackPicturesDeleted: number
  feedbackDeleted: number
  personalFieldsEnabled: boolean
  personalFieldsCutoff: string | null
  personalFieldsEligible: number
  personalFieldsRemoved: number
}

export async function runSoftPurge(
  db: PostgresJsDatabase<typeof schema>,
  now: Date = new Date(),
  removal: { run?: (db: PostgresJsDatabase<typeof schema>) => Promise<PersonalRemovalRun> } = {},
): Promise<SoftPurgeResult> {
  const cutoffIso = new Date(now.getTime() - PURGE_AFTER_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const nowIso = now.toISOString()

  const candidates = await db.execute<{ instance_id: string; teammate_id: string }>(
    sql`
      SELECT instance_id::text AS instance_id, teammate_id::text AS teammate_id
      FROM instance_attestation
      WHERE ts_start < ${cutoffIso}::timestamptz
        AND ts_actual_end IS NOT NULL
        AND ts_purged IS NULL
    `,
  )

  const purged: string[] = []
  for (const row of candidates) {
    await db.execute(sql`
      UPDATE instance_attestation
      SET principal_email = NULL,
          claimed_email = NULL,
          raw_project_code = NULL,
          display_name = NULL,
          notes = NULL,
          ts_purged = ${nowIso}::timestamptz
      WHERE instance_id = ${row.instance_id}::uuid AND ts_purged IS NULL
    `)
    await recordAuditEvent(db, {
      eventType: 'session-pii-purged',
      actorTeammateId: row.teammate_id,
      actorSystem: 'session-attestation-purge-worker',
      subjectKind: 'session',
      subjectId: row.instance_id,
      payload: { purgedAt: nowIso, cutoff: cutoffIso },
    })
    purged.push(row.instance_id)
  }

  const oldFeedback = await purgeFeedback(db, now)

  const people = await (removal.run ?? ((d) => runPersonalFieldRemoval(d)))(db)
  return {
    purgedSessionIds: purged,
    feedbackPicturesDeleted: oldFeedback.pictures,
    feedbackDeleted: oldFeedback.feedback,
    personalFieldsEnabled: people.enabled,
    personalFieldsCutoff: people.cutoff,
    personalFieldsEligible: people.eligible,
    personalFieldsRemoved: people.removed,
  }
}
