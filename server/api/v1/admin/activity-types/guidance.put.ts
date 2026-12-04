import { defineEventHandler, getHeader } from 'h3'
import { z } from 'zod'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { clientAddress } from '../../../../utils/client-address'
import {
  assertRegionExists,
  readTaggingGuidance,
  writeTaggingGuidance,
  TAGGING_GUIDANCE_MAX,
} from '../../../../usage/tagging-guidance'

const Body = z.object({
  region_id: z.string().uuid().optional(),
  body: z.string().max(TAGGING_GUIDANCE_MAX).refine((s) => !s.includes('\u0000'), 'No NUL characters'),
})

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const input = await readValidated(event, Body)

  // why(rbac): a region admin is forced to their own region so a stray body field cannot widen the write.
  const regionId = caller.role === 'admin' ? caller.regionId : (input.region_id ?? caller.regionId)
  await requireRegionScope(event, regionId)

  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    await assertRegionExists(tx, regionId)
    const before = await readTaggingGuidance(tx, regionId)
    await writeTaggingGuidance(tx, regionId, input.body, caller.teammateId)
    const stored = input.body.trim() === '' ? '' : input.body
    await recordAuditEvent(tx, {
      eventType: 'tagging-guidance-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'region',
      subjectId: regionId,
      payload: { region_id: regionId, from_length: before.length, to_length: stored.length },
      ipAddress: ip,
      userAgent: ua,
    })
    return { region_id: regionId, body: stored, max_length: TAGGING_GUIDANCE_MAX }
  })
})
