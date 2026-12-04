import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { readValidated } from '../../../utils/validated-body'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { peopleSettings } from '../../../m365/people'
import { M365PeopleSettingsBody } from '../../../../shared/schemas/m365'
import { clientAddress } from '../../../utils/client-address'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, M365PeopleSettingsBody)
  return await withRequestRls(event, async (tx) => {
    await tx.execute(sql`LOCK TABLE m365_people_setting IN SHARE ROW EXCLUSIVE MODE`)
    const before = await peopleSettings(tx)
    await tx.execute(sql`
      INSERT INTO m365_people_setting (key, fetch_dial, ask_dial, ingest_cap, updated_by, updated_at)
      VALUES ('policy', ${body.fetchDial}, ${body.askDial}, ${body.ingestCap}, ${caller.teammateId}::uuid, now())
      ON CONFLICT (key) DO UPDATE SET
        fetch_dial = EXCLUDED.fetch_dial, ask_dial = EXCLUDED.ask_dial, ingest_cap = EXCLUDED.ingest_cap,
        updated_by = EXCLUDED.updated_by, updated_at = now()`)
    const settings = await peopleSettings(tx)
    await recordAuditEvent(tx, {
      eventType: 'm365-people-settings-changed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { before, after: settings },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { settings }
  })
})
