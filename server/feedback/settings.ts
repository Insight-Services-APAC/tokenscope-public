import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { Session } from '../utils/auth'
import { FEEDBACK_SETTINGS_DEFAULT, type FeedbackButton, type FeedbackSettings } from '../../shared/schemas/feedback'

type Db = PostgresJsDatabase<Record<string, unknown>>

export async function feedbackSettings(db: Db): Promise<FeedbackSettings> {
  const [row] = [
    ...(await db.execute<FeedbackSettings & Record<string, unknown>>(sql`
      SELECT enabled, pictures, repository, issues, app_id FROM feedback_setting WHERE key = 'policy'`)),
  ]
  return row ? { enabled: row.enabled, pictures: row.pictures, repository: row.repository, issues: row.issues, app_id: row.app_id } : { ...FEEDBACK_SETTINGS_DEFAULT }
}

export async function saveFeedbackSettings(db: Db, next: FeedbackSettings, by: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO feedback_setting (key, enabled, pictures, repository, issues, app_id, updated_by, updated_at)
    VALUES ('policy', ${next.enabled}, ${next.pictures}, ${next.repository}, ${next.issues}, ${next.app_id}, ${by}::uuid, now())
    ON CONFLICT (key) DO UPDATE SET enabled = EXCLUDED.enabled, pictures = EXCLUDED.pictures,
      repository = EXCLUDED.repository, issues = EXCLUDED.issues, app_id = EXCLUDED.app_id,
      updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`)
}

export async function feedbackButton(db: Db, session: Session): Promise<FeedbackButton> {
  if (session.impersonatorOid) return 'none'
  const [row] = [
    ...(await db.execute<{ enabled: boolean | null; sent: boolean }>(sql`
      SELECT (SELECT s.enabled FROM feedback_setting s WHERE s.key = 'policy') AS enabled,
             EXISTS (SELECT 1 FROM feedback f WHERE f.teammate_id = ${session.teammateId}::uuid) AS sent`)),
  ]
  if (row?.enabled ?? FEEDBACK_SETTINGS_DEFAULT.enabled) return 'send'
  return row?.sent ? 'read' : 'none'
}
