import { defineEventHandler, getValidatedQuery } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { requestClock } from '../../../utils/request-clock'
import {
  instanceMetricColumns,
  instanceProjectionWindow,
  projectInstanceRow,
  type InstanceMetricRow,
} from '../../../utils/instance-projection'

const Query = z.object({
  limit: z.coerce.number().int().positive().max(500).default(100),
  offset: z.coerce.number().int().nonnegative().default(0),
  spend: z.enum(['month', 'none']).default('month'),
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const query = await getValidatedQuery(event, (data) => Query.parse(data))
  const window = instanceProjectionWindow(new Date(requestClock(event).now))

  const rows = await withRequestRls(event, async (tx) =>
    tx.execute<InstanceMetricRow & Record<string, unknown>>(sql`
      SELECT
        ia.instance_id::text                                        AS instance_id,
        ia.tool                                                     AS tool,
        ia.display_name                                             AS display_name,
        ia.raw_project_code                                         AS raw_project_code,
        ia.ts_start::text                                           AS ts_start,
        ia.ts_actual_end::text                                      AS ts_actual_end,
        ${instanceMetricColumns(window, { spend: query.spend === 'month' })}
      FROM instance_attestation ia
      WHERE ia.teammate_id = ${session.teammateId}::uuid
      ORDER BY ia.ts_start DESC
      LIMIT ${query.limit} OFFSET ${query.offset}
    `),
  )

  return {
    instances: [...rows].map((r) => projectInstanceRow(r, window)),
  }
})
