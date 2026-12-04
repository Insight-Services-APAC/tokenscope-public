import { createError, defineEventHandler, readValidatedBody, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { OVER_EMISSION_REASON_API_UNCORROBORATED } from '../../../../../usage/over-emission-detection'
import { resolveFlag } from '../../../../../usage/over-emission-resolve'
import { ESCALATED_AT_FORMAT, escalatedFlagKey } from '../../../../../notifications/over-emission'
import { clearCondition } from '../../../../../alerts'

const Body = z
  .object({
    action: z.enum(['quarantine', 'accept']),
    conversation_id: z.string().min(1).max(256).optional(),
  })
  .refine((b) => b.action !== 'quarantine' || !!b.conversation_id, {
    message: 'Name the session that is wrong (conversation_id).',
  })

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireRole(event, 'admin')
  const idParsed = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!idParsed.success) throw createError({ statusCode: 400, statusMessage: 'Invalid flag id' })
  const id = idParsed.data
  const body = await readValidatedBody(event, (d) => Body.parse(d))

  return await withRequestRls(event, async (tx) => {
    const [flag] = [
      ...(await tx.execute<{ teammate_id: string; state: string; over_usd: string; day: string; tool: string; escalated_at: string | null }>(sql`
        SELECT teammate_id::text AS teammate_id, state, over_usd::text AS over_usd, day::text AS day, tool,
               to_char(resolved_at AT TIME ZONE 'UTC', ${ESCALATED_AT_FORMAT}) AS escalated_at
          FROM over_emission
         WHERE id = ${id}::uuid AND reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED}
           AND (${isPlatformAdmin(session.role)}::boolean OR region_id = ${session.regionId}::uuid)
         FOR UPDATE
      `)),
    ]
    if (!flag) throw createError({ statusCode: 404, statusMessage: 'Flag not found' })
    if (flag.state !== 'escalated') {
      throw createError({ statusCode: 409, statusMessage: 'This flag is no longer waiting for an admin.' })
    }
    const state = await resolveFlag(
      tx,
      { id, teammateId: flag.teammate_id, day: flag.day, tool: flag.tool, overUsd: flag.over_usd },
      { action: body.action, conversationId: body.conversation_id, actorId: session.teammateId, by: 'admin' },
    )
    if (flag.escalated_at) await clearCondition(tx, 'over-emission-escalated', escalatedFlagKey(id, flag.escalated_at))
    await recordAuditEvent(tx, {
      eventType: 'over-emission-admin-decided',
      actorTeammateId: session.teammateId,
      subjectKind: 'over-emission',
      subjectId: id,
      payload: {
        action: body.action,
        teammate_id: flag.teammate_id,
        ...(body.conversation_id ? { conversation_id: body.conversation_id } : {}),
      },
    })
    return { id, state }
  })
})
