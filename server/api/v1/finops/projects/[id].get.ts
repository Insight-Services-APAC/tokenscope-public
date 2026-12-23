import { defineEventHandler, getHeader } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { clientAddress } from '../../../../utils/client-address'
import { projectMeta, projectOpportunities } from '../../../../finops/detail'
import { finopsIdParam, finopsNotFound, requireFinops } from '../../../../finops/guard'
import { requestClock } from '../../../../utils/request-clock'
import type { ProjectOpportunitiesBody } from '../../../../../shared/finops/opportunities'

export default defineEventHandler(async (event): Promise<ProjectOpportunitiesBody> => {
  const caller = await requireFinops(event)
  const projectId = finopsIdParam(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => {
    const meta = await projectMeta(tx, projectId)
    if (!meta) finopsNotFound('project')
    const body = await projectOpportunities(tx, clock, meta)
    // why(security): a project grid names its members, so it leaves an audit row like opening a person.
    await recordAuditEvent(tx, {
      eventType: 'finops-project-opened',
      actorTeammateId: caller.teammateId,
      subjectKind: 'project',
      subjectId: projectId,
      payload: { leverDay: body.clock.leverDay, members: body.members.length },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return body
  })
})
