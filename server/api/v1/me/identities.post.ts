import { createError, defineEventHandler, readValidatedBody } from 'h3'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { translatePgConstraintError } from '../../../utils/pg-constraint-error'
import { advisoryXactLock } from '../../../db/advisory-lock'

export const MAX_SELF_LINKED_IDENTITIES = 10

const Body = z.object({
  system: z.enum(['claude-code', 'github', 'copilot-cli', 'other']),
  identifier: z.string().min(3).max(200).regex(/^[\w.@+-]+$/, 'invalid identifier characters'),
  identifier_kind: z.enum(['email', 'username']).default('email'),
})

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidatedBody(event, (d) => Body.parse(d))
  const identifier = body.identifier.trim().toLowerCase()

  const conflict = (detail: string) =>
    createError({
      statusCode: 409,
      statusMessage: 'Conflict',
      data: { type: 'https://tokenscope.example.com/errors/identity-conflict', title: 'Cannot link identity', status: 409, detail },
    })

  try {
    const id = await withRequestRls(event, async (tx) => {
      const [me] = await tx.execute<{ email: string }>(
        sql`SELECT email FROM teammate WHERE id = ${session.teammateId}::uuid`,
      )
      if (me && me.email.toLowerCase() === identifier) throw conflict('That is already your primary identity.')

      // why(rls): teammate is an RLS-bootstrap table (row security off); if that changes, move this probe into a SECURITY DEFINER function.
      const [otherPrimary] = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM teammate
        WHERE lower(email) = ${identifier} AND id <> ${session.teammateId}::uuid LIMIT 1
      `)
      if (otherPrimary) throw conflict('That identity belongs to another teammate.')

      const [existing] = await tx.execute<{ teammate_id: string }>(sql`
        SELECT teammate_id::text AS teammate_id FROM teammate_identity_map
        WHERE system = ${body.system} AND lower(identifier) = ${identifier} LIMIT 1
      `)
      if (existing) {
        throw conflict(
          existing.teammate_id === session.teammateId
            ? 'Already linked to your account.'
            : 'That identity is linked to another teammate.',
        )
      }

      await tx.execute(advisoryXactLock('principal', session.teammateId))
      const [held] = await tx.execute<{ n: number }>(sql`
        SELECT COUNT(*)::int AS n FROM teammate_identity_map
        WHERE teammate_id = ${session.teammateId}::uuid AND source = 'self'
      `)
      if ((held?.n ?? 0) >= MAX_SELF_LINKED_IDENTITIES) {
        throw conflict(
          `You already have ${MAX_SELF_LINKED_IDENTITIES} linked identities, the most allowed. Unlink one before adding another.`,
        )
      }

      const [row] = await tx.execute<{ id: string }>(sql`
        INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, source, is_canonical)
        VALUES (${session.teammateId}::uuid, ${body.system}, ${identifier}, ${body.identifier_kind}, 'self', false)
        RETURNING id::text AS id
      `)
      await recordAuditEvent(tx as never, {
        eventType: 'identity-linked',
        actorTeammateId: session.teammateId,
        actorSystem: 'me-identities',
        subjectKind: 'teammate',
        subjectId: session.teammateId,
        payload: { system: body.system, identifier, kind: body.identifier_kind, verified: false },
      })
      return row!.id
    })
    return { id, system: body.system, identifier, kind: body.identifier_kind, verified: false }
  } catch (err: unknown) {
    translatePgConstraintError(err, {
      '23505': {
        title: 'Cannot link identity',
        detail: 'That identity was linked concurrently (it already belongs to a teammate).',
      },
    })
  }
})
