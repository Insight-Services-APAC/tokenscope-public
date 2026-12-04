import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { topupWarnUsd } from '../../../../db/topup-warning'
import { TopupWarnUsdSchema } from '../../../../../shared/override-warnings'
import { clientAddress } from '../../../../utils/client-address'

const Body = z.object({ warn_usd: TopupWarnUsdSchema })

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const before = await topupWarnUsd(tx)
    await tx.execute(sql`
      INSERT INTO topup_warning_setting (key, warn_usd, updated_by, updated_at)
      VALUES ('policy', ${body.warn_usd}, ${caller.teammateId}::uuid, now())
      ON CONFLICT (key) DO UPDATE SET warn_usd = EXCLUDED.warn_usd, updated_by = EXCLUDED.updated_by, updated_at = now()`)
    await recordAuditEvent(tx, {
      eventType: 'topup-warning-setting-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { from: before, to: body.warn_usd },
      ipAddress: ip,
      userAgent: ua,
    })
    return { warn_usd: body.warn_usd }
  })
})
