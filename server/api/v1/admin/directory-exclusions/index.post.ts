import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { upnGlobToSqlLike, validateExclusionPattern } from '../../../../utils/directory-exclusions'
import { LIKE_ESCAPE } from '../../../../utils/sql-like'
import { clientAddress } from '../../../../utils/client-address'

const Body = z.object({
  pattern: z.string().trim().min(1).max(200),
  note: z.string().trim().max(500).optional(),
})

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  if (!(isPlatformAdmin(caller.role))) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/forbidden',
        title: 'Forbidden',
        status: 403,
        detail: 'Directory-exclusion patterns are org-wide config; requires an Admin.',
      },
    })
  }
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const invalid = validateExclusionPattern(body.pattern)
  if (invalid) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid exclusion pattern',
      data: {
        type: 'https://tokenscope.example.com/errors/validation',
        title: 'Invalid exclusion pattern',
        status: 400,
        detail: invalid,
      },
    })
  }
  const pattern = body.pattern.trim()

  return await withRequestRls(event, async (tx) => {
    let created: { id: string } | undefined
    try {
      ;[created] = [
        ...(await tx.execute<{ id: string }>(sql`
          INSERT INTO directory_exclusion_pattern (pattern, note, created_by)
          VALUES (${pattern}, ${body.note ?? null}, ${caller.teammateId}::uuid)
          RETURNING id::text AS id
        `)),
      ]
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23505': {
          status: 409,
          title: 'Pattern already exists',
          detail: 'That exclusion pattern is already configured.',
        },
      })
    }

    const like = upnGlobToSqlLike(pattern)
    const matchRows = await tx.execute<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM teammate
      WHERE is_active = TRUE AND NOT provisional AND lower(email) LIKE ${like} ESCAPE ${LIKE_ESCAPE}
    `)
    const matchedExisting = Number([...matchRows][0]?.n ?? '0')

    await recordAuditEvent(tx, {
      eventType: 'directory-exclusion-added',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { pattern, note: body.note ?? null, matched_existing_count: matchedExisting },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: created!.id,
      pattern,
      note: body.note ?? null,
      matched_existing_count: matchedExisting,
    }
  })
})
