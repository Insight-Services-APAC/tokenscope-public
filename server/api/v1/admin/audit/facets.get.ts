import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { auditRegionScopeClause } from '../../../../utils/audit-scope'
import { AUTOMATIC_EVENT_TYPES } from '../../../../../shared/audit/event-catalog'

const ACTOR_CAP = 500
// why(perf): the people filter lists who acted lately, not everyone who ever did. A DISTINCT over the whole log was the slow half of this page.
const RECENT_DAYS = 90

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const scope = auditRegionScopeClause(session)

  return withRequestRls(event, async (tx) => {
    const actors = await tx.execute<{ id: string; name: string | null; email: string | null }>(sql`
      SELECT DISTINCT ae.actor_teammate_id::text AS id, ta.display_name AS name, ta.email
      FROM audit_event ae
      JOIN teammate ta ON ta.id = ae.actor_teammate_id
      WHERE ae.ts_recorded >= now() - make_interval(days => ${RECENT_DAYS})
        AND ae.event_type <> ALL(${sql.param([...AUTOMATIC_EVENT_TYPES])}::text[])
        ${scope}
      ORDER BY name NULLS LAST, ta.email, id
      LIMIT ${ACTOR_CAP + 1}
    `)
    const actorRows = [...actors]
    return {
      actors: actorRows
        .slice(0, ACTOR_CAP)
        .map((r) => ({ teammateId: r.id, name: r.name, email: r.email })),
      truncated: actorRows.length > ACTOR_CAP,
    }
  })
})
