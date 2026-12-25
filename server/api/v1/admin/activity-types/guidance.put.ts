import { createError, defineEventHandler, getHeader } from 'h3'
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
  // why(security): demo readers share this sign-in, and the text reaches other visitors' coding agents.
  if (event.context.sharedDemo) {
    throw createError({ statusCode: 403, statusMessage: 'This is a shared demo: the tagging guidance cannot be changed here.' })
  }
  assertSameOrigin(event)
  const input = await readValidated(event, Body)

  // why(rbac): another region is refused, not swapped for the caller's own: a swap saves one region's text over another's.
  const regionId = input.region_id ?? caller.regionId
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
