import { createError, getRouterParam, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { placeTeammate, REHOME_REMOVED_DETAIL } from '../../../../../db/place-teammate'
import { defineDecisionWritingHandler } from '../../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../../utils/client-address'

const Body = z
  .object({
    org_unit_id: z.string().uuid(),
    rehome: z.unknown().optional(),
  })
  .refine((d) => d.rehome === undefined, { message: REHOME_REMOVED_DETAIL })

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)

  const idParse = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!idParse.success) throw createError({ statusCode: 400, statusMessage: 'Invalid teammate id' })
  const teammateId = idParse.data
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const placed = await placeTeammate(event, tx, {
      teammateId,
      orgUnitId: body.org_unit_id,
      targetPolicy: 'any-active-unit',
      caller: { teammateId: caller.teammateId },
      ipAddress: ip,
      userAgent: ua,
    })
    return {
      id: placed.id,
      org_unit_id: placed.orgUnitId,
      outcome: placed.outcome,
    }
  })
})
