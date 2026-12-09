import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { fyStartMonth } from '../../../../db/financial-year'
import { clientAddress } from '../../../../utils/client-address'

const Body = z.object({ start_month: z.number().int().min(1).max(12) })

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const before = await fyStartMonth(tx)
    await tx.execute(sql`
      INSERT INTO financial_year_setting (key, start_month, updated_by, updated_at)
      VALUES ('policy', ${body.start_month}, ${caller.teammateId}::uuid, now())
      ON CONFLICT (key) DO UPDATE SET start_month = EXCLUDED.start_month, updated_by = EXCLUDED.updated_by, updated_at = now()`)
    await recordAuditEvent(tx, {
      eventType: 'financial-year-setting-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { from: before, to: body.start_month },
      ipAddress: ip,
      userAgent: ua,
    })
    return { start_month: body.start_month }
  })
})
