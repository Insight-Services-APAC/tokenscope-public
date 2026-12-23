import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { readValidated } from '../../../../utils/validated-body'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { ensureRealIdentity } from '../../../../auth/ensure-real-identity'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { reportAccessGrant } from '../../../../../drizzle/schema'
import { ReportAccessGrantBody } from '../../../../../shared/schemas/report-access'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, ReportAccessGrantBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    if (body.expires_at) {
      const [fresh] = [
        ...(await tx.execute<{ ok: boolean }>(sql`
          SELECT ${body.expires_at}::timestamptz > now() AS ok`)),
      ]
      if (!fresh?.ok) {
        throw createError({
          statusCode: 400,
          statusMessage: 'Invalid expiry',
          data: {
            type: 'https://tokenscope.example.com/errors/validation',
            title: 'Invalid expiry',
            status: 400,
            detail: 'expires_at must be in the future.',
          },
        })
      }
    }
    const targetRows = await tx.execute<{
      id: string
      email: string
      is_active: boolean
      provisional: boolean
    }>(sql`
      SELECT id::text AS id, email, is_active, provisional
      FROM teammate WHERE id = ${body.teammate_id}::uuid LIMIT 1
    `)
    const target = [...targetRows][0]
    if (!target) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Teammate not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Teammate not found',
          status: 404,
          detail: 'No teammate matches that id.',
        },
      })
    }
    if (!target.is_active || target.provisional) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Teammate not eligible',
        data: {
          type: 'https://tokenscope.example.com/errors/validation',
          title: 'Teammate not eligible',
          status: 400,
          detail:
            'Report-access grants require an active, confirmed teammate (not deactivated or provisional).',
        },
      })
    }

    // why(security): access given to a bare address would pass to whoever holds that address at the first sign-in, so it is tied to a directory account first.
    const real = await ensureRealIdentity(tx, body.teammate_id, caller.teammateId, 'report-access-grant')
    const teammateId = real.teammateId

    const superseded = await tx.execute<{ id: string }>(sql`
      UPDATE report_access_grant
         SET revoked_at = now(), revoked_by = ${caller.teammateId}::uuid
       WHERE teammate_id = ${teammateId}::uuid
         AND permission = ${body.permission}
         AND revoked_at IS NULL
         AND expires_at IS NOT NULL AND expires_at <= now()
       RETURNING id::text AS id
    `)
    const supersededRow = [...superseded][0]
    if (supersededRow) {
      await recordAuditEvent(tx, {
        eventType: 'report-access-revoked',
        actorTeammateId: caller.teammateId,
        subjectKind: 'teammate',
        subjectId: teammateId,
        payload: {
          before: { permission: body.permission },
          after: { revoked_at: new Date().toISOString() },
          context: {
            grant_id: supersededRow.id,
            teammate_id: teammateId,
            reason: 'expired-superseded',
          },
        },
        ipAddress: ip,
        userAgent: ua,
      })
    }

    let created:
      | {
          id: string
          teammateId: string
          permission: string
          grantedBy: string | null
          grantedAt: Date
          expiresAt: Date | null
        }
      | undefined
    try {
      ;[created] = await tx
        .insert(reportAccessGrant)
        .values({
          teammateId,
          permission: body.permission,
          grantedBy: caller.teammateId,
          ...(body.expires_at ? { expiresAt: new Date(body.expires_at) } : {}),
        })
        .returning()
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23505': {
          title: 'Already granted',
          detail: `This teammate already holds an active ${body.permission} grant.`,
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'report-access-granted',
      actorTeammateId: caller.teammateId,
      subjectKind: 'teammate',
      subjectId: teammateId,
      payload: {
        before: null,
        after: {
          permission: body.permission,
          expires_at: body.expires_at ?? null,
          teammate_email: real.email,
        },
        context: { teammate_id: teammateId },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: created!.id,
      teammate_id: created!.teammateId,
      permission: created!.permission,
      granted_by: created!.grantedBy,
      granted_at: created!.grantedAt,
      expires_at: created!.expiresAt,
    }
  })
})
