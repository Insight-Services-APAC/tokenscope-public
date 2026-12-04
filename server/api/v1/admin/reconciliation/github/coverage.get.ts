import { defineEventHandler, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { getValidated } from '../../../../../utils/validated-body'
import {
  loadPersistedEnterpriseCoverage,
  loadAllPersistedCoverage,
} from '../../../../../reconciliation/coverage-store'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const Query = z.object({ enterpriseId: z.string().regex(UUID_RE).optional() })

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const query = await getValidated(event, Query)

  return withRequestRls(event, async (db) => {
    if (query.enterpriseId) {
      const rows = await db.execute<{ id: string }>(
        sql`SELECT id::text AS id FROM provider_enterprise WHERE id = ${query.enterpriseId}::uuid AND provider = 'github' LIMIT 1`,
      )
      if ([...rows].length === 0) {
        throw createError({
          statusCode: 404,
          statusMessage: 'Enterprise not found',
          data: {
            type: 'https://tokenscope.example.com/errors/not-found',
            title: 'Enterprise not found',
            status: 404,
            detail: 'No github provider_enterprise matches enterpriseId.',
          },
        })
      }
      const coverage = await loadPersistedEnterpriseCoverage(db, query.enterpriseId)
      return { coverage }
    }

    const coverage = await loadAllPersistedCoverage(db)
    return { coverage }
  })
})
