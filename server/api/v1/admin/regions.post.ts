import { createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { readValidated, lowercaseSlug } from '../../../utils/validated-body'
import { region, orgUnit } from '../../../../drizzle/schema'
import { defineDecisionWritingHandler } from '../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../utils/client-address'

const Body = z.object({
  code: lowercaseSlug({ min: 2, max: 40, label: 'Region code' }),
  display_name: z.string().min(1).max(120),
})

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const dupe = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM region WHERE code = ${body.code} LIMIT 1
    `)
    if ([...dupe][0]) {
      throw createError({
        statusCode: 409,
        statusMessage: `Region code '${body.code}' already exists`,
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Region code already exists',
          status: 409,
          detail: `Region code '${body.code}' already exists — codes are unique.`,
        },
      })
    }

    const [created] = await tx
      .insert(region)
      .values({
        code: body.code,
        displayName: body.display_name,
      })
      .returning({ id: region.id, code: region.code, displayName: region.displayName })

    await tx.insert(orgUnit).values({
      regionId: created!.id,
      path: body.code.replace(/-/g, '_'),
      code: 'default',
      displayName: `${body.display_name} (default)`,
      unitType: 'bu',
      isCostOwningUnit: true,
    })

    await recordAuditEvent(tx, {
      eventType: 'region-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'region',
      subjectId: created!.id,
      payload: {
        code: body.code,
        display_name: body.display_name,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id: created!.id, code: created!.code, display_name: created!.displayName }
  })
})
