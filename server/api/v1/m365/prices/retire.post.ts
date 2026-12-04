import { defineEventHandler, getHeader, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { livePrices } from '../../../../m365/prices'
import { afterCreditPriceChange } from '../../../../m365/people'
import { M365PriceRetireBody } from '../../../../../shared/schemas/m365'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, M365PriceRetireBody)
  return await withRequestRls(event, async (tx) => {
    const [row] = [
      ...(await tx.execute<{ kind: string; effective_month: string; funding_class: string | null; usd_per_unit: string }>(sql`
        UPDATE m365_price SET retired_at = now() WHERE id = ${body.id}::uuid AND retired_at IS NULL
        RETURNING kind, to_char(effective_month, 'YYYY-MM') AS effective_month, funding_class, usd_per_unit::text AS usd_per_unit`)),
    ]
    if (!row) throw createError({ statusCode: 404, statusMessage: 'Not Found', data: { detail: 'No such price.' } })
    if (row.kind === 'credit' && row.funding_class === null) await afterCreditPriceChange(tx, `${row.effective_month}-01`)
    await recordAuditEvent(tx, {
      eventType: 'm365-price-retired',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { kind: row.kind, effectiveMonth: row.effective_month, fundingClass: row.funding_class, before: Number(row.usd_per_unit), after: null },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { prices: await livePrices(tx) }
  })
})
