import { createError, defineEventHandler, readValidatedBody } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { mailAvailable } from '../../../alerts/mail/settings'
import { AT_ONCE_CHOICES, SUMMARY_CHOICES, atOnceChoicesFor } from '../../../../shared/alerts/mail'

const Body = z
  .object({
    summary: z.enum(SUMMARY_CHOICES).optional(),
    atOnce: z.array(z.enum(AT_ONCE_CHOICES.map((c) => c.key) as [string, ...string[]])).max(10).optional(),
    offered: z.literal(true).optional(),
  })
  .strict()

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  if (!(await withRequestRls(event, (tx) => mailAvailable(tx)))) throw createError({ statusCode: 409, statusMessage: 'This TokenScope does not send email' })
  const body = await readValidatedBody(event, (d) => Body.parse(d))
  const allowed = new Set(atOnceChoicesFor(session.role).map((c) => c.key as string))
  if (body.atOnce?.some((k) => !allowed.has(k))) {
    throw createError({ statusCode: 403, statusMessage: 'That email choice is not open to you' })
  }
  const atOnce = body.atOnce ? [...new Set(body.atOnce)] : null
  return withRequestRls(event, async (tx) => {
    const [row] = [
      ...(await tx.execute<{ summary: string; at_once: string[] }>(sql`
        INSERT INTO alert_mail_preference (teammate_id, summary, summary_since, at_once, at_once_since, offered_at)
        VALUES (${session.teammateId}::uuid, ${body.summary ?? 'off'},
                ${body.summary && body.summary !== 'off' ? sql`now()` : sql`NULL`},
                ${sql.param(atOnce ?? [])}::text[],
                (SELECT COALESCE(jsonb_object_agg(k, now()), '{}'::jsonb) FROM unnest(${sql.param(atOnce ?? [])}::text[]) k),
                ${body.offered ? sql`now()` : sql`NULL`})
        ON CONFLICT (teammate_id) DO UPDATE SET
          summary = ${body.summary ? sql`EXCLUDED.summary` : sql`alert_mail_preference.summary`},
          summary_since = ${
            body.summary
              ? sql`CASE WHEN EXCLUDED.summary = 'off' THEN NULL
                         WHEN alert_mail_preference.summary = 'off' THEN now()
                         ELSE COALESCE(alert_mail_preference.summary_since, now()) END`
              : sql`alert_mail_preference.summary_since`
          },
          at_once = ${atOnce ? sql`EXCLUDED.at_once` : sql`alert_mail_preference.at_once`},
          at_once_since = ${
            atOnce
              ? sql`(SELECT COALESCE(jsonb_object_agg(k, COALESCE(alert_mail_preference.at_once_since->k, to_jsonb(now()))), '{}'::jsonb)
                       FROM unnest(EXCLUDED.at_once) k)`
              : sql`alert_mail_preference.at_once_since`
          },
          offered_at = COALESCE(alert_mail_preference.offered_at, EXCLUDED.offered_at),
          updated_at = now()
        RETURNING summary, at_once`)),
    ]
    if (body.summary || atOnce) {
      await recordAuditEvent(tx, {
        eventType: 'alert-mail-preferences-changed',
        actorTeammateId: session.teammateId,
        subjectKind: 'teammate',
        subjectId: session.teammateId,
        payload: { summary: row!.summary, at_once: row!.at_once },
      })
    }
    return { summary: row!.summary, atOnce: row!.at_once }
  })
})
