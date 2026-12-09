import { defineEventHandler } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { loadUntaggedWorklist } from '../../../../usage/untagged-worklist'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const nowIso = new Date(requestClock(event).now).toISOString()
  return await withRequestRls(event, (rtx) =>
    loadUntaggedWorklist(rtx as unknown as PostgresJsDatabase<Record<string, unknown>>, session.teammateId, nowIso),
  )
})
