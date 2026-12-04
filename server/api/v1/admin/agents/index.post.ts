import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { readValidated } from '../../../../utils/validated-body'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requestClock } from '../../../../utils/request-clock'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { clientAddress } from '../../../../utils/client-address'
import { requireAgentCostOn } from '../../../../agent-cost/gate'
import { loadLinkableProject } from '../../../../agent-cost/admin-links'
import { ManualAgentBody } from '../../../../../shared/schemas/agent-cost'

export default defineEventHandler(async (event) => {
  requireAgentCostOn(event)
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, ManualAgentBody)
  const today = requestClock(event).today
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const project = await loadLinkableProject(event, tx, body.projectId, today)
    let id: string
    try {
      const [a] = await tx.execute<{ id: string }>(sql`
        INSERT INTO agent (kind, name, region_id, created_by)
        VALUES (${body.kind}, ${body.name}, ${caller.regionId}::uuid, ${caller.teammateId}::uuid)
        RETURNING id::text AS id`)
      id = a!.id
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23505': { title: 'Agent already added', detail: `A ${body.kind} agent named '${body.name}' is already on your region's list.` },
      })
    }
    await tx.execute(sql`
      INSERT INTO agent_project_link (agent_id, project_id, from_day, created_by)
      VALUES (${id}::uuid, ${project.id}::uuid, ${today}::date, ${caller.teammateId}::uuid)`)
    await recordAuditEvent(tx, {
      eventType: 'agent-added',
      actorTeammateId: caller.teammateId,
      subjectKind: 'agent',
      subjectId: id,
      payload: {
        name: body.name,
        kind: body.kind,
        before: null,
        after: { projectId: project.id, projectCode: project.code, fromDay: today },
      },
      ipAddress: ip,
      userAgent: ua,
    })
    return { id, kind: body.kind, name: body.name, projectId: project.id, fromDay: today }
  })
})
