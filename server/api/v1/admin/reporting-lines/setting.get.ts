import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { JOB_FUNCTION_FIELDS } from '../../../../../shared/reports/reporting-line'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  return await withRequestRls(event, async (tx) => {
    const [row] = [
      ...(await tx.execute<{ field: string; built_at: string | null; people: number }>(sql`
        SELECT job_function_field AS field, built_at::text AS built_at, people FROM reporting_line_setting`)),
    ]
    return {
      jobFunctionField: row?.field ?? 'job_title',
      builtAt: row?.built_at ? new Date(row.built_at).toISOString() : null,
      people: row?.people ?? 0,
      fields: [...JOB_FUNCTION_FIELDS],
    }
  })
})
