import { createError, defineEventHandler } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { schema } from '../../../../db'
import { withRequestRls } from '../../../../db/request-rls'
import { getGrantsForTeammate } from '../../../../utils/me-queries'

const Query = z.object({
  teammate_id: z.string().uuid(),
})

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const { teammate_id } = await getValidated(event, Query)

  const grants = await withRequestRls(event, async (tx) => {
    const [tm] = await tx
      .select({ regionId: schema.teammate.regionId })
      .from(schema.teammate)
      .where(eq(schema.teammate.id, teammate_id))
      .limit(1)
    if (!tm) {
      throw createError({ statusCode: 404, statusMessage: 'Teammate not found' })
    }

    // why(rbac): region admins are bound to the teammate's region; platform-admin passes through.
    await requireRegionScope(event, tm.regionId)

    return getGrantsForTeammate(
      tx as unknown as PostgresJsDatabase<Record<string, unknown>>,
      teammate_id,
    )
  })
  return { teammate_id, grants }
})
