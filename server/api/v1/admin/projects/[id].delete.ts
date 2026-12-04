import { defineEventHandler, createError, getRouterParam, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { clearProject } from '../../../../alerts'
import { recordAuditEvent } from '../../../../db/audit'
import { lockProjectRow } from '../../../../projects/last-manager'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)

  const parsedId = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!parsedId.success) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid project id',
      data: {
        type: 'https://tokenscope.example.com/errors/invalid-input',
        title: 'Invalid project id',
        status: 400,
        detail: 'Expected a canonical UUID in the URL path.',
      },
    })
  }
  const projectId = parsedId.data
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const existing = await tx.execute<{ id: string; code: string; region_id: string }>(sql`
      SELECT id::text AS id, code, region_id::text AS region_id
      FROM project WHERE id = ${projectId}::uuid LIMIT 1
    `)
    const projectRow = [...existing][0]
    if (!projectRow) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Project not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Project not found',
          status: 404,
          detail: 'No project matches the supplied id (or RLS denied access).',
        },
      })
    }

    await requireRegionScope(event, projectRow.region_id)

    await lockProjectRow(tx, projectId)

    const refs = await tx.execute<{
      attribution_refs: string
      repo_refs: string
      allocation_refs: string
      assignment_refs: string
      inbox_refs: string
    }>(sql`
      SELECT
        (SELECT COUNT(*) FROM attribution_record WHERE project_id = ${projectId}::uuid)::text
          AS attribution_refs,
        (SELECT COUNT(*) FROM repo_project_map  WHERE project_id = ${projectId}::uuid)::text
          AS repo_refs,
        (SELECT COUNT(*) FROM allocation
           WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid)::text
          AS allocation_refs,
        (SELECT COUNT(*) FROM project_assignment WHERE project_id = ${projectId}::uuid)::text
          AS assignment_refs,
        (SELECT COUNT(*) FROM inbox_item
           WHERE related_entity_kind = 'project' AND related_entity_id = ${projectId}::uuid)::text
          AS inbox_refs
    `)
    const r = [...refs][0]!
    const blockers: string[] = []
    if (Number(r.attribution_refs) > 0) blockers.push('attributed spend')
    if (Number(r.repo_refs) > 0) blockers.push('tagged repos')

    if (blockers.length > 0) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Project has spend or tagged repos',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Cannot delete',
          status: 409,
          detail: `Cannot delete: project still has ${blockers.join(' and ')}. End the project instead (set an end date).`,
          blockers,
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'project-deleted',
      actorTeammateId: caller.teammateId,
      subjectKind: 'project',
      subjectId: projectId,
      payload: {
        code: projectRow.code,
        region_id: projectRow.region_id,
        cascaded: {
          allocations: Number(r.allocation_refs),
          member_assignments: Number(r.assignment_refs),
          inbox_items: Number(r.inbox_refs),
        },
        had_attribution: Number(r.attribution_refs) > 0,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    try {
      await tx.execute(sql`DELETE FROM session_assignment WHERE project_id = ${projectId}::uuid`)
      await tx.execute(sql`DELETE FROM project_assignment WHERE project_id = ${projectId}::uuid`)
      await tx.execute(sql`DELETE FROM allocation   WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid`)
      await tx.execute(sql`DELETE FROM limit_policy WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid`)
      await clearProject(tx, projectId)
      await tx.execute(sql`DELETE FROM inbox_item
        WHERE related_entity_kind = 'project' AND related_entity_id = ${projectId}::uuid`)
      await tx.execute(sql`DELETE FROM project WHERE id = ${projectId}::uuid`)
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === '23503') {
        throw createError({
          statusCode: 409,
          statusMessage: 'Project gained spend or a repo concurrently',
          data: {
            type: 'https://tokenscope.example.com/errors/conflict',
            title: 'Cannot delete',
            status: 409,
            detail: 'The project gained spend or a tagged repo while deleting. End it instead.',
          },
        })
      }
      throw err
    }

    return {
      id: projectId,
      code: projectRow.code,
      deleted: true,
      cascaded: {
        allocations: Number(r.allocation_refs),
        member_assignments: Number(r.assignment_refs),
        inbox_items: Number(r.inbox_refs),
      },
    }
  })
})
