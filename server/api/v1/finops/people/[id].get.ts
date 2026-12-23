import { defineEventHandler, getHeader } from 'h3'
import { recordAuditEvent } from '../../../../db/audit'
import { withRequestRls } from '../../../../db/request-rls'
import { personMeta, personOpportunities } from '../../../../finops/detail'
import { finopsIdParam, finopsNotFound, requireFinops } from '../../../../finops/guard'
import { clientAddress } from '../../../../utils/client-address'
import { requestClock } from '../../../../utils/request-clock'
import type { PersonOpportunitiesBody } from '../../../../../shared/finops/opportunities'

export default defineEventHandler(async (event): Promise<PersonOpportunitiesBody> => {
  const caller = await requireFinops(event)
  const teammateId = finopsIdParam(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => {
    const meta = await personMeta(tx, teammateId)
    if (!meta) finopsNotFound('person')
    // why(security): the opening is written in the same transaction as the read, so a person's insights are never shown without its audit row.
    await recordAuditEvent(tx, {
      eventType: 'finops-person-opened',
      actorTeammateId: caller.teammateId,
      subjectKind: 'teammate',
      subjectId: meta.id,
      payload: { targetEmail: meta.email },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return await personOpportunities(tx, clock, meta)
  })
})
