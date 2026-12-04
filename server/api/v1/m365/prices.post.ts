import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { readValidated } from '../../../utils/validated-body'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { livePrices } from '../../../m365/prices'
import { afterCreditPriceChange } from '../../../m365/people'
import { M365PriceBody } from '../../../../shared/schemas/m365'
import { clientAddress } from '../../../utils/client-address'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, M365PriceBody)
  const month = `${body.effectiveMonth}-01`
  const cls = body.fundingClass ?? null
  return await withRequestRls(event, async (tx) => {
    const before = [
      ...(await tx.execute<{ usd_per_unit: string }>(sql`
        UPDATE m365_price SET retired_at = now()
         WHERE retired_at IS NULL AND kind = ${body.kind} AND effective_month = ${month}::date
           AND coalesce(funding_class, '') = ${cls ?? ''}
        RETURNING usd_per_unit::text AS usd_per_unit`)),
    ][0]
    await tx.execute(sql`
      INSERT INTO m365_price (kind, effective_month, funding_class, usd_per_unit, set_by)
      VALUES (${body.kind}, ${month}::date, ${cls}, ${body.usdPerUnit}, ${caller.teammateId}::uuid)`)
    if (body.kind === 'credit' && cls === null) await afterCreditPriceChange(tx, month)
    await recordAuditEvent(tx, {
      eventType: 'm365-price-set',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: {
        kind: body.kind,
        effectiveMonth: body.effectiveMonth,
        fundingClass: cls,
        before: before ? Number(before.usd_per_unit) : null,
        after: body.usdPerUnit,
      },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { prices: await livePrices(tx) }
  })
})
