import { createError, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { getDirectoryUserByOid } from '../../../../../azure/directory'
import { assignUnitOwner } from '../../../../../db/org-unit-owner-assign'
import { defineDecisionWritingHandler } from '../../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../../utils/client-address'

const Body = z
  .object({
    teammate_id: z.string().uuid().optional(),
    oid: z.string().trim().min(1).max(200).optional(),
  })
  .refine((b) => (b.teammate_id ? 1 : 0) + (b.oid ? 1 : 0) === 1, {
    message: 'Provide exactly one of teammate_id or oid',
  })

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'org unit id')
  const body = await readValidated(event, Body)
  const ipAddress = clientAddress(event) ?? null
  const userAgent = getHeader(event, 'user-agent') ?? null

  const dir = body.oid ? await getDirectoryUserByOid(body.oid) : null
  if (body.oid && !dir) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Directory user not found',
      data: {
        type: 'https://tokenscope.example.com/errors/directory-user',
        title: 'Directory user not found',
        status: 404,
        detail: 'No Entra directory user matches that object id.',
      },
    })
  }
  return await withRequestRls(event, async (tx) => {
    const r = await assignUnitOwner(
      tx,
      { orgUnitId: id, owner: dir ? { dir } : { teammateId: body.teammate_id! } },
      {
        caller: { teammateId: caller.teammateId, role: caller.role },
        assertRegionScope: async (regionId) => {
          await requireRegionScope(event, regionId)
        },
        ipAddress,
        userAgent,
      },
    )
    return {
      id: r.id,
      teammate_id: r.teammateId,
      email: r.email,
      display_name: r.displayName,
      identity_adopted: r.identityAdopted,
      provisioned: r.provisioned,
    }
  })
})
