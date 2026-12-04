import { createError, defineEventHandler, readValidatedBody, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { OVER_EMISSION_REASON_API_UNCORROBORATED } from '../../../../../usage/over-emission-detection'
import { resolveFlag } from '../../../../../usage/over-emission-resolve'

const Body = z
  .object({
    action: z.enum(['quarantine', 'accept', 'escalate']),
    conversation_id: z.string().min(1).max(256).optional(),
  })
  .refine((b) => b.action !== 'quarantine' || !!b.conversation_id, {
    message: 'quarantine requires conversation_id (the suspect session you are flagging).',
  })

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const idParsed = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!idParsed.success) throw createError({ statusCode: 400, statusMessage: 'Invalid flag id' })
  const id = idParsed.data
  const body = await readValidatedBody(event, (d) => Body.parse(d))

  return await withRequestRls(event, async (tx) => {
    const flagRows = await tx.execute<{ state: string; over_usd: string; day: string; tool: string }>(sql`
      SELECT state, over_usd::text AS over_usd, day::text AS day, tool FROM over_emission
      WHERE id = ${id}::uuid AND teammate_id = ${session.teammateId}::uuid
        AND reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED}
      FOR UPDATE
    `)
    const flag = [...flagRows][0]
    // why(rls): over_emission is a FORCE row-security table; a flag that is not yours 404s like a missing one.
    if (!flag) throw createError({ statusCode: 404, statusMessage: 'Flag not found or not yours' })
    if (flag.state !== 'open') throw createError({ statusCode: 409, statusMessage: 'Flag already resolved' })
    const state = await resolveFlag(
      tx,
      { id, teammateId: session.teammateId, day: flag.day, tool: flag.tool, overUsd: flag.over_usd },
      { action: body.action, conversationId: body.conversation_id, actorId: session.teammateId, by: 'developer' },
    )

    await recordAuditEvent(tx, {
      eventType: 'over-emission-resolved',
      actorTeammateId: session.teammateId,
      subjectKind: 'over-emission',
      subjectId: id,
      payload: { action: body.action, ...(body.conversation_id ? { conversation_id: body.conversation_id } : {}) },
    })

    return { id, state }
  })
})
