import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { mailAvailable } from '../../../alerts/mail/settings'
import { atOnceChoicesFor, isAtOnceKey, type MailPreferences, type SummaryChoice } from '../../../../shared/alerts/mail'

export default defineEventHandler(async (event): Promise<MailPreferences> => {
  const session = await requireAuth(event)
  const choices = atOnceChoicesFor(session.role).map((c) => ({ key: c.key, label: c.label }))
  const { available, row } = await withRequestRls(event, async (tx) => {
    if (!(await mailAvailable(tx))) return { available: false, row: undefined }
    const [r] = [
      ...(await tx.execute<{ summary: SummaryChoice; at_once: string[]; offered: boolean }>(sql`
        SELECT summary, at_once, offered_at IS NOT NULL AS offered
          FROM alert_mail_preference WHERE teammate_id = ${session.teammateId}::uuid`)),
    ]
    return { available: true, row: r }
  })
  if (!available) return { available: false, summary: 'off', atOnce: [], choices, offered: false }
  const allowed = new Set(choices.map((c) => c.key))
  return {
    available: true,
    summary: row?.summary ?? 'off',
    atOnce: (row?.at_once ?? []).filter(isAtOnceKey).filter((k) => allowed.has(k)),
    choices,
    offered: row?.offered ?? false,
  }
})
