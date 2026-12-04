import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { assertSameOrigin } from '../../../auth/csrf'
import { requireMailAdmin, mailAdminView, vaultProblem } from '../../../utils/mail-admin'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { readValidated } from '../../../utils/validated-body'
import { effectiveMailSettings } from '../../../alerts/mail/settings'
import { MailSettingsBody, acsEndpointOrigin, type MailSettings } from '../../../../shared/alerts/mail-settings'
import { clientAddress } from '../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireMailAdmin(event)
  assertSameOrigin(event)
  const body = await readValidated(event, MailSettingsBody)
  const next: MailSettings = { ...body, smtpHost: body.smtpHost.toLowerCase(), acsEndpoint: body.acsEndpoint ? (acsEndpointOrigin(body.acsEndpoint) ?? '') : '' }
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  try {
    return await withRequestRls(event, async (tx) => {
      const before = await effectiveMailSettings(tx)
      await tx.execute(sql`
        INSERT INTO mail_settings (id, route, acs_endpoint, smtp_host, smtp_port, smtp_username, from_address, from_name,
                                   daily_limit, summary_hour_utc, weekly_day, updated_by, updated_at)
        VALUES (true, ${next.route}, ${next.acsEndpoint}, ${next.smtpHost}, ${next.smtpPort}, ${next.smtpUsername},
                ${next.fromAddress}, ${next.fromName}, ${next.dailyLimit}, ${next.summaryHourUtc}, ${next.weeklyDay},
                ${caller.teammateId}::uuid, now())
        ON CONFLICT (id) DO UPDATE SET
          route = EXCLUDED.route, acs_endpoint = EXCLUDED.acs_endpoint, smtp_host = EXCLUDED.smtp_host,
          smtp_port = EXCLUDED.smtp_port, smtp_username = EXCLUDED.smtp_username, from_address = EXCLUDED.from_address,
          from_name = EXCLUDED.from_name, daily_limit = EXCLUDED.daily_limit, summary_hour_utc = EXCLUDED.summary_hour_utc,
          weekly_day = EXCLUDED.weekly_day, updated_by = EXCLUDED.updated_by, updated_at = now()`)
      const changed = (Object.keys(next) as (keyof MailSettings)[]).filter((k) => next[k] !== before.settings[k])
      await recordAuditEvent(tx, {
        eventType: 'mail-settings-updated',
        actorTeammateId: caller.teammateId,
        subjectKind: 'mail-settings',
        payload: { changed, from: before.source },
        ipAddress: ip,
        userAgent: ua,
      })
      return mailAdminView(tx)
    })
  } catch (e) {
    return vaultProblem(e)
  }
})
