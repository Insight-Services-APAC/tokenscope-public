import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { clientAddress } from '../../../../../utils/client-address'

interface CardRow extends Record<string, unknown> {
  id: string
  scope_key: string
  region_id: string | null
  cou_id: string | null
  effective: string
  version: number
  retired_at: string | null
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'rate-card id')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const rows = await tx.execute<CardRow>(sql`
      SELECT id::text AS id,
             scope_key,
             region_id::text AS region_id,
             cou_id::text AS cou_id,
             effective::text AS effective,
             version,
             retired_at::text AS retired_at
        FROM rate_card
       WHERE id = ${id}::uuid
       LIMIT 1
    `)
    const card = [...rows][0]
    if (!card) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Rate card not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Rate card not found',
          status: 404,
          detail: 'No rate card matches the supplied id.',
        },
      })
    }

    if (card.region_id === null) {
      if (!(isPlatformAdmin(caller.role))) {
        throw createError({
          statusCode: 403,
          statusMessage: 'Forbidden',
          data: {
            type: 'https://tokenscope.example.com/errors/forbidden',
            title: 'Forbidden',
            status: 403,
            detail: 'A global rate card can only be retired by an Admin.',
          },
        })
      }
    } else {
      await requireRegionScope(event, card.region_id)
    }

    if (card.retired_at !== null) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Rate card already retired',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Rate card already retired',
          status: 409,
          detail: `This card was retired at ${card.retired_at}.`,
        },
      })
    }

    // why(invariant): the daily price refresh can end this card and start its successor between the read above and this write; retiring the ended one would leave the successor in force while the Admin reads "retired".
    const updated = await tx.execute<{ retired_at: string }>(sql`
      UPDATE rate_card SET retired_at = now()
       WHERE id = ${id}::uuid AND retired_at IS NULL AND effective = ${card.effective}::tstzrange
       RETURNING retired_at::text AS retired_at
    `)
    const retiredAt = [...updated][0]?.retired_at
    if (!retiredAt) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Rate card changed',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Rate card changed',
          status: 409,
          detail: 'This card was retired or replaced by a newer version meanwhile. Nothing was changed. Reload the page and look again.',
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'rate-card-retired',
      actorTeammateId: caller.teammateId,
      subjectKind: 'rate-card',
      subjectId: id,
      payload: {
        scope_key: card.scope_key,
        region_id: card.region_id,
        cou_id: card.cou_id,
        effective: card.effective,
        version: card.version,
        retired_at: retiredAt,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id, retired_at: retiredAt }
  })
})
