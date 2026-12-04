import { defineEventHandler } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { getMyGrants } from '../../../../utils/me-queries'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const grants = await withRequestRls(event, (tx) =>
    getMyGrants(tx as unknown as PostgresJsDatabase<Record<string, unknown>>, session.teammateId),
  )
  return { grants }
})
