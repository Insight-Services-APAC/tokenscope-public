import { createError, defineEventHandler, getQuery } from 'h3'
import { sql } from 'drizzle-orm'
import { getDb } from '../../../db'
import { recordAuditEvent } from '../../../db/audit'
import { readSecret } from '../../../secrets/vault'
import { verifyStopToken } from '../../../alerts/mail/stop-link'
import { stopWhatLabel } from '../../../../shared/alerts/mail'

export default defineEventHandler(async (event) => {
  let stopSecret: string | null
  try {
    stopSecret = await readSecret('mail-stop-link-secret')
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Try again in a moment' })
  }
  if (!stopSecret || stopSecret.length < 32) throw createError({ statusCode: 404, statusMessage: 'This link does not work' })
  const t = getQuery(event).t
  const check = verifyStopToken(stopSecret, typeof t === 'string' ? t : undefined, new Date())
  if (!check.ok) {
    throw createError({
      statusCode: check.reason === 'expired' ? 410 : 404,
      statusMessage: check.reason === 'expired' ? 'This link has expired' : 'This link does not work',
    })
  }
  const db = getDb()
  await db.transaction(async (tx) => {
    const [r] = [
      ...(await tx.execute<{ changed: boolean }>(sql`
        SELECT alert_mail_stop(${check.teammateId}::uuid, ${check.what}, ${check.since.toISOString()}::timestamptz) AS changed`)),
    ]
    if (!r?.changed) return
    await recordAuditEvent(tx, {
      eventType: 'alert-mail-stopped',
      actorTeammateId: check.teammateId,
      actorSystem: 'mail-stop-link',
      subjectKind: 'teammate',
      subjectId: check.teammateId,
      payload: { what: check.what },
    })
  })
  return { stopped: stopWhatLabel(check.what) }
})
