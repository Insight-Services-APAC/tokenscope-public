import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { issueSystemToken } from '../../../../system-access/credential'
import { DEFAULT_RATE_LIMIT_PER_MINUTE, MAX_RATE_LIMIT_PER_MINUTE } from '../../../../../shared/system-access/types'
import { clientAddress } from '../../../../utils/client-address'

const Body = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).optional(),
    scope_kind: z.enum(['regions', 'projects']),
    region_ids: z.array(z.string().uuid()).max(50).default([]),
    project_ids: z.array(z.string().uuid()).max(500).default([]),
    rate_limit_per_minute: z.number().int().min(1).max(MAX_RATE_LIMIT_PER_MINUTE).default(DEFAULT_RATE_LIMIT_PER_MINUTE),
  })
  .superRefine((b, ctx) => {
    const named = b.scope_kind === 'regions' ? b.region_ids : b.project_ids
    const other = b.scope_kind === 'regions' ? b.project_ids : b.region_ids
    if (named.length === 0) ctx.addIssue({ code: 'custom', message: `Name at least one ${b.scope_kind === 'regions' ? 'region' : 'project'}.` })
    if (other.length > 0) ctx.addIssue({ code: 'custom', message: 'A system identity is scoped to regions or to projects, not both.' })
  })

function badScope(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: detail,
    data: { type: 'https://tokenscope.example.com/errors/validation', title: 'Invalid request', status: 400, detail },
  })
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ids = [...new Set(body.scope_kind === 'regions' ? body.region_ids : body.project_ids)]
  const issued = issueSystemToken()
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const found = [
      ...(await tx.execute<{ n: string }>(
        body.scope_kind === 'regions'
          ? sql`SELECT count(*)::text AS n FROM region WHERE id = ANY(${sql.param(ids)}::uuid[])`
          : sql`SELECT count(*)::text AS n FROM project WHERE id = ANY(${sql.param(ids)}::uuid[])`,
      )),
    ][0]
    if (Number(found?.n ?? 0) !== ids.length) {
      badScope(`One or more ${body.scope_kind === 'regions' ? 'regions' : 'projects'} do not exist.`)
    }
    const [row] = [
      ...(await tx.execute<{ id: string }>(sql`
        INSERT INTO system_client
          (name, description, token_hash, token_hint, scope_kind, region_ids, project_ids, rate_limit_per_minute, created_by)
        VALUES (${body.name}, ${body.description ?? null}, ${issued.hash}, ${issued.hint}, ${body.scope_kind},
                ${sql.param(body.scope_kind === 'regions' ? ids : [])}::uuid[],
                ${sql.param(body.scope_kind === 'projects' ? ids : [])}::uuid[],
                ${body.rate_limit_per_minute}, ${caller.teammateId}::uuid)
        RETURNING id::text AS id`)),
    ]
    await recordAuditEvent(tx, {
      eventType: 'system-client-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'system-client',
      subjectId: row!.id,
      // why(security): the token and its hash are never written to the audit trail; the hint is the last four characters.
      payload: {
        name: body.name,
        scope_kind: body.scope_kind,
        region_ids: body.scope_kind === 'regions' ? ids : [],
        project_ids: body.scope_kind === 'projects' ? ids : [],
        rate_limit_per_minute: body.rate_limit_per_minute,
        token_hint: issued.hint,
      },
      ipAddress: ip,
      userAgent: ua,
    })
    return { id: row!.id, name: body.name, token: issued.token, token_hint: issued.hint }
  })
})
