import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { STRETCH_MAX_PERSON_BACKDATE_MS, type WorkSource } from '../../shared/work/stretch'
import { isReleaseActivity } from '../../shared/work/report'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface StretchLabel {
  activity: string | null
  use_case: string | null
  work_item: string | null
  source: WorkSource
  repo_fingerprint: string | null
}

interface LatestStretch extends StretchLabel, Record<string, unknown> {
  until: string
}

// why(invariant): a Release stretch counts its work item as delivered, which the person has just said it was not, so it comes back as unlabelled; only detection may name no activity.
function labelToPutBack(last: StretchLabel | undefined): StretchLabel {
  if (last && !isReleaseActivity(last.activity)) return last
  return {
    activity: null,
    use_case: null,
    work_item: last?.work_item ?? null,
    source: 'detection',
    repo_fingerprint: last?.repo_fingerprint ?? null,
  }
}

// why(invariant): a session the person used in the last week is relabelled whole up to `now`, from before its first row so one that arrives late is placed as the person said; one that ended before the week is refused. From `now` the label that was in force comes back, so later work is labelled as before and a lower source is not overruled by a word about the past.
// why(invariant): the session's own tag (session_assignment.activity) is never written here, because placement puts it on every new row. Written under the session lock the caller holds.
export async function relabelSessionAsPerson(
  tx: Tx,
  teammateId: string,
  sessionId: string,
  activity: string,
  now: Date,
): Promise<{ rows: number; until: string }> {
  const cutoff = new Date(now.getTime() - STRETCH_MAX_PERSON_BACKDATE_MS).toISOString()
  // why(invariant): with no stretch, new rows carried the folder's default activity as the client sent it, which only a row without a work source still shows. While the session has its own tag, that is what the row shows instead, and placement keeps applying it.
  const [used] = await tx.execute<{ recent: boolean; folder_default: string | null }>(sql`
    SELECT COALESCE(MAX(ts_event) >= ${cutoff}::timestamptz, false) AS recent,
           CASE WHEN NOT EXISTS (
             SELECT 1 FROM session_assignment sa
              WHERE sa.claude_session_id = ${sessionId} AND sa.teammate_id = ${teammateId}::uuid AND sa.activity IS NOT NULL
           ) THEN (array_agg(CASE WHEN work_source IS NULL THEN activity END ORDER BY ts_event DESC))[1] END AS folder_default
      FROM attribution_record
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid`)
  if (!used?.recent) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Too old to relabel',
      data: { detail: 'The session ended more than 7 days ago, so its activity can no longer be relabelled.' },
    })
  }
  const [last] = await tx.execute<LatestStretch>(sql`
    SELECT activity, use_case, work_item, source, repo_fingerprint,
           to_char(GREATEST(ts_from, ${now.toISOString()}::timestamptz) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS until
      FROM work_stretch
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid
     ORDER BY ts_from DESC, created_at DESC LIMIT 1`)
  const until = last?.until ?? now.toISOString()
  const back = labelToPutBack(last ?? { activity: used.folder_default || null, use_case: null, work_item: null, source: 'detection', repo_fingerprint: null })
  const rows = await tx.execute<{ id: string }>(sql`
    UPDATE attribution_record
       SET activity = ${activity}, use_case = NULL, work_source = 'person', ts_recorded = now()
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid AND ts_event < ${until}::timestamptz
    RETURNING id::text AS id`)
  await tx.execute(sql`
    UPDATE work_stretch SET activity = ${activity}, use_case = NULL, source = 'person'
     WHERE claude_session_id = ${sessionId} AND teammate_id = ${teammateId}::uuid`)
  await tx.execute(sql`
    INSERT INTO work_stretch (teammate_id, claude_session_id, activity, use_case, work_item, source, ts_from, repo_fingerprint, created_at)
    VALUES (${teammateId}::uuid, ${sessionId}, ${activity}::text, NULL, NULL, 'person', 'epoch'::timestamptz, NULL, clock_timestamp()),
           (${teammateId}::uuid, ${sessionId}, ${back.activity}::text, ${back.use_case}::text, ${back.work_item}::text, ${back.source}::text,
            ${until}::timestamptz, ${back.repo_fingerprint}::text, clock_timestamp())`)
  return { rows: rows.length, until }
}
