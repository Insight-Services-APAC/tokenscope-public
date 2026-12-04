import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { suggestProjects } from '../../../../usage/project-suggestions'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const nowIso = new Date(requestClock(event).now).toISOString()
  return await withRequestRls(event, (rls) =>
    suggestProjects(rls as unknown as PostgresJsDatabase<Record<string, unknown>>, session.teammateId, nowIso),
  )
})
