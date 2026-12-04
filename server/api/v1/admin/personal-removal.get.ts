import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { personalRemovalStatus } from '../../../identity/personal-removal'

export default defineEventHandler(async (event) => {
  // why(rbac): the counts span every region and the removal is estate-wide, so a region admin must not read them.
  await requireRole(event, 'platform-admin')
  return withRequestRls(event, async (tx) => {
    const status = await personalRemovalStatus(tx)
    const [last] = [
      ...(await tx.execute<{ finished_at: string; removed: number | null; eligible: number | null }>(sql`
        SELECT to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at,
               (result->>'personalFieldsRemoved')::int AS removed,
               (result->>'personalFieldsEligible')::int AS eligible
          FROM worker_run
         WHERE worker_name = 'soft-purge' AND status = 'success' AND finished_at IS NOT NULL
           AND result ? 'personalFieldsRemoved'
         ORDER BY started_at DESC LIMIT 1`)),
    ]
    return {
      ...status,
      lastRun: last ? { finishedAt: last.finished_at, removed: last.removed ?? 0, eligible: last.eligible ?? 0 } : null,
    }
  })
})
