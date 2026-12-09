import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { suggestProjects } from '../../../../usage/project-suggestions'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const nowIso = new Date(requestClock(event).now).toISOString()
  // why(invariant): the rollup gate and the rollup read must see one snapshot, as on My usage; under read committed a retag landing between them could be read from a day the gate judged fresh.
  return await withRequestRls(
    event,
    (rls) => suggestProjects(rls as unknown as PostgresJsDatabase<Record<string, unknown>>, session.teammateId, nowIso),
    { isolationLevel: 'repeatable read' },
  )
})
