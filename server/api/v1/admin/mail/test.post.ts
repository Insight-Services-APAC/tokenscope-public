import { createError, defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireMailAdmin } from '../../../../utils/mail-admin'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { resolveMailStatus, settingNameOf } from '../../../../alerts/mail/settings'
import { MailRefusal, testEmailAnswer } from '../../../../alerts/mail/refusal'
import { clientAddress } from '../../../../utils/client-address'

const PER_MINUTE = 3

function missingWords(m: string): string {
  return m === 'passwordForOtherRelay'
    ? 'the relay password (it was set for a different relay host, port or user name; set it again in Secrets)'
    : settingNameOf(m)
}

export default defineEventHandler(async (event) => {
  const caller = await requireMailAdmin(event)
  assertSameOrigin(event)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const prep = await withRequestRls(event, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'mail-test:' + caller.teammateId}, 0))`)
    const [{ n }] = [
      ...(await tx.execute<{ n: number }>(sql`
        SELECT COUNT(*)::int AS n FROM audit_event
         WHERE event_type = 'mail-test-sent' AND actor_teammate_id = ${caller.teammateId}::uuid
           AND ts_recorded > now() - interval '1 minute'`)),
    ] as [{ n: number }]
    if (n >= PER_MINUTE) throw createError({ statusCode: 429, statusMessage: 'Too many test emails: wait a minute' })
    const [me] = [...(await tx.execute<{ email: string | null }>(sql`SELECT email FROM teammate WHERE id = ${caller.teammateId}::uuid`))]
    const status = await resolveMailStatus(tx)
    await recordAuditEvent(tx, {
      eventType: 'mail-test-sent',
      actorTeammateId: caller.teammateId,
      subjectKind: 'teammate',
      subjectId: caller.teammateId,
      payload: { status: status.status },
      ipAddress: ip,
      userAgent: ua,
    })
    return { to: me?.email ?? null, status }
  })
  const { to, status } = prep
  if (!to) return { ok: false as const, error: 'Your teammate record has no email address.' }
  if (status.status === 'vault-unreachable') return { ok: false as const, error: 'The vault could not be reached, so the password could not be read.' }
  if (status.status === 'not-configured') return { ok: false as const, error: 'Email is off.' }
  if (status.status === 'not-supported') return { ok: false as const, error: 'This TokenScope was deployed with a mail route it does not have.' }
  if (status.status === 'incomplete') {
    return { ok: false as const, error: `Email is not set up yet. Missing: ${status.missing.map(missingWords).join(', ')}.` }
  }
  try {
    await status.route.send(
      {
        to,
        subject: 'TokenScope test email',
        text: 'This is a test email from TokenScope. Email is working. You can ignore it.',
        html: '<p>This is a test email from TokenScope. Email is working. You can ignore it.</p>',
        unsubscribeUrl: status.origin,
      },
      { detailed: true },
    )
    return { ok: true as const, to }
  } catch (e) {
    if (e instanceof MailRefusal) {
      return { ok: false as const, error: testEmailAnswer(e) }
    }
    return { ok: false as const, error: 'The mail route failed.' }
  } finally {
    await status.route.close?.()
  }
})
