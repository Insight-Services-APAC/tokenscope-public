import {
  createError,
  defineEventHandler,
  getRouterParam,
  readValidatedBody,
} from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { evaluateRevokeSessions } from '../../../../../auth/admin-guards'
import { recordAuditEvent } from '../../../../../db/audit'
import { refuseDemoReaderChange } from '../../../../../auth/shared-demo'
import { endLiveDevicesOf } from '../../../../../utils/device-lifecycle'
import type { Role } from '../../../../../../shared/auth/roles'

const Body = z.object({
  reason: z.string().max(200).optional(),
})

interface TargetRow extends Record<string, unknown> {
  id: string
  region_id: string
  email: string
  role: Role
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)

  const id = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!id.success) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid teammate id',
      data: {
        type: 'https://tokenscope.example.com/errors/invalid-input',
        title: 'Invalid teammate id',
        status: 400,
        detail: 'Expected a canonical UUID in the URL path.',
      },
    })
  }
  const teammateId = id.data

  let body: z.infer<typeof Body>
  try {
    body = await readValidatedBody(event, (data) =>
      Body.parse(data ?? {}),
    )
  } catch (err) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid body',
      data: {
        type: 'https://tokenscope.example.com/errors/invalid-input',
        title: 'Invalid body',
        status: 400,
        detail: (err as Error).message,
      },
    })
  }

  await withRequestRls(event, async (tx) => {
    const targetRows = await tx.execute<TargetRow>(sql`
      SELECT id::text AS id, region_id::text AS region_id, email, role
      FROM teammate WHERE id = ${teammateId}::uuid LIMIT 1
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
          detail: 'No teammate matches the supplied id (or RLS denied access).',
        },
      })
    }

    await requireRegionScope(event, target.region_id)
    refuseDemoReaderChange(event.context.sharedDemoReaders, target.email)

    const verdict = evaluateRevokeSessions(
      { role: caller.role, teammateId: caller.teammateId },
      { id: target.id, regionId: target.region_id, role: target.role },
    )
    if (!verdict.allowed) {
      throw createError({
        statusCode: verdict.status,
        statusMessage: 'Refused',
        data: {
          type: `https://tokenscope.example.com/errors/${verdict.reason}`,
          title: 'Refused',
          status: verdict.status,
          detail: 'Session revocation refused.',
          reason: verdict.reason,
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'teammate-sessions-revoked',
      actorTeammateId: caller.teammateId,
      actorSystem: 'admin-ui',
      subjectKind: 'teammate',
      subjectId: target.id,
      payload: {
        reason: body.reason ?? null,
        byUser: false,
        targetEmail: target.email,
        regionId: target.region_id,
        selfRevoke: caller.teammateId === target.id,
      },
    })

    await tx.execute(sql`
      UPDATE teammate SET revoked_at = NOW(), emit_revoked_at = NOW() WHERE id = ${target.id}::uuid
    `)

    await endLiveDevicesOf(tx as never, target.id)
    await tx.execute(sql`
      UPDATE oauth_token SET revoked_at = NOW()
      WHERE teammate_id = ${target.id}::uuid AND revoked_at IS NULL
    `)
  })

  return { ok: true }
})
