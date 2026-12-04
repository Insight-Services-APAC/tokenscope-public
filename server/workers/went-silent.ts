import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { BEARER_AUTH_FAILED, openBearerFailureExists } from '../db/instance-health'

export interface WentSilentResult {
  instancesFailing: number
  alertsDispatched: number
  skippedExisting: number
  autoResolved: number
}


interface FailingInstanceRow extends Record<string, unknown> {
  instance_id: string
  teammate_id: string
  teammate_email: string
  teammate_display_name: string | null
  raw_project_code: string | null
  device_name: string | null
  detected_at: string
}

export async function runWentSilent(
  db: PostgresJsDatabase<typeof schema>,
  _opts?: { now?: Date },
): Promise<WentSilentResult> {

  const runStarted = await startRun(db)

  const rows = await db.execute<FailingInstanceRow>(sql`
    SELECT ia.instance_id::text                  AS instance_id,
           ia.teammate_id::text                  AS teammate_id,
           t.email                               AS teammate_email,
           t.display_name                        AS teammate_display_name,
           ia.raw_project_code                   AS raw_project_code,
           NULLIF(ia.display_name, '')           AS device_name,
           to_char(MAX(h.detected_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS detected_at
      FROM instance_attestation_health h
      JOIN instance_attestation ia ON ia.instance_id = h.instance_id
      JOIN teammate t ON t.id = ia.teammate_id
     WHERE h.status = ${BEARER_AUTH_FAILED}
       AND h.resolved_at IS NULL
       AND ${openBearerFailureExists(sql`ia.instance_id`)}
       AND ia.ts_actual_end IS NULL
       AND NOT (t.emit_revoked_at IS NOT NULL AND t.emit_revoked_at > ia.ts_start)
     GROUP BY ia.instance_id, ia.teammate_id, t.email, t.display_name, ia.raw_project_code, ia.display_name
  `)

  let alertsDispatched = 0
  let skippedExisting = 0

  for (const r of rows) {
    const projectSuffix = r.raw_project_code ? ` (${r.raw_project_code})` : ''
    const reported = await reportCondition(
      db,
      'went-silent',
      { key: `instance:${r.instance_id}:${r.detected_at}`, teammateId: r.teammate_id },
      {
        line: `${r.device_name ? `Your device ${r.device_name}` : 'Your device'}${projectSuffix} cannot send usage: its sign-in was rejected`,
        deviceName: r.device_name,
        instanceId: r.instance_id,
        detectedAt: r.detected_at,
        reason: 'bearer-auth-failed',
        hint: 'Your device emit credential was rejected (401) at /bearer, so telemetry stopped. Run /tokenscope:status; if NOT EMITTING, re-provision emit via the tokenscope-setup MCP prompt.',
        relatedEntityKind: 'instance',
        relatedEntityId: r.instance_id,
      },
    )
    if (reported.opened) alertsDispatched += 1
    else skippedExisting += 1
  }

  const autoResolved = await clearUnseen(db, 'went-silent', runStarted)

  return {
    instancesFailing: rows.length,
    alertsDispatched,
    skippedExisting,
    autoResolved,
  }
}
