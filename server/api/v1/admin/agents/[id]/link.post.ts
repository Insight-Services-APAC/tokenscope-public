import { defineEventHandler, getHeader, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { readValidated } from '../../../../../utils/validated-body'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requestClock } from '../../../../../utils/request-clock'
import { translatePgConstraintError } from '../../../../../utils/pg-constraint-error'
import { clientAddress } from '../../../../../utils/client-address'
import { requireAgentCostOn } from '../../../../../agent-cost/gate'
import {
  agentNotFound,
  applyAgentLink,
  loadAdminAgent,
  loadLinkableProject,
  lockAgent,
  problem,
} from '../../../../../agent-cost/admin-links'
import { AgentIdParam, AgentLinkBody } from '../../../../../../shared/schemas/agent-cost'

export default defineEventHandler(async (event) => {
  requireAgentCostOn(event)
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = AgentIdParam.safeParse(getRouterParam(event, 'id'))
  if (!id.success) throw agentNotFound()
  const body = await readValidated(event, AgentLinkBody)
  const today = requestClock(event).today
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    await lockAgent(tx, id.data)
    const agent = await loadAdminAgent(event, tx, id.data)
    const [seen] = await tx.execute<{ first_seen: string | null }>(sql`SELECT first_seen::text AS first_seen FROM agent WHERE id = ${agent.id}::uuid`)
    const fromDay = body.fromDay ?? seen?.first_seen ?? today
    if (fromDay > today) problem(422, 'Day is in the future', 'Choose today or an earlier day.')
    const project = await loadLinkableProject(event, tx, body.projectId, fromDay)
    let moved: Awaited<ReturnType<typeof applyAgentLink>>
    try {
      moved = await applyAgentLink(event, tx, agent.id, project.id, fromDay, today, caller.teammateId)
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23P01': { title: 'Link overlaps another', detail: 'That day overlaps another link of this agent. Reload and try again.' },
      })
    }
    await recordAuditEvent(tx, {
      eventType: 'agent-linked',
      actorTeammateId: caller.teammateId,
      subjectKind: 'agent',
      subjectId: agent.id,
      payload: {
        name: agent.name,
        kind: agent.kind,
        foundryResource: agent.foundryResource,
        before: moved.before,
        after: moved.after,
      },
      ipAddress: ip,
      userAgent: ua,
    })
    return { id: agent.id, projectId: project.id, fromDay }
  })
})
