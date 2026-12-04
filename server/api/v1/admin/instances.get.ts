import { defineEventHandler } from 'h3'
import { getValidated } from '../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { requestClock } from '../../../utils/request-clock'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../utils/sql-like'
import {
  instanceMetricColumns,
  instanceProjectionWindow,
  instanceStatePredicate,
  INSTANCE_STATES,
  projectInstanceRow,
  type InstanceMetricRow,
} from '../../../utils/instance-projection'
import { ADMIN_LIST_SEARCH_MAX } from '../../../../shared/schemas/admin-list-search'

const Query = z.object({
  region: z.string().uuid().optional(),
  limit: z.coerce.number().int().positive().max(500).default(100),
  offset: z.coerce.number().int().nonnegative().default(0),
  q: z.string().trim().max(ADMIN_LIST_SEARCH_MAX).optional(),
  status: z.enum(INSTANCE_STATES).optional(),
  tool: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
})

interface AdminInstanceRow extends InstanceMetricRow, Record<string, unknown> {
  teammate_id: string
  teammate_email: string
  teammate_display_name: string | null
  last_bearer_at: string | null
  client_platform: string | null
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const query = await getValidated(event, Query)
  const region = query.region ?? session.regionId
  await requireRegionScope(event, region)

  const window = instanceProjectionWindow(new Date(requestClock(event).now))

  const like = query.q ? `%${escapeLikeLiteral(query.q)}%` : null
  const filters = sql.join(
    [
      like
        ? sql`AND (t.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR t.email ILIKE ${like} ESCAPE ${LIKE_ESCAPE})`
        : sql``,
      query.status ? sql`AND ${instanceStatePredicate(query.status, window)}` : sql``,
      query.tool ? sql`AND ia.tool = ${query.tool}` : sql``,
    ],
    sql` `,
  )

  const { rows, total, tools } = await withRequestRls(event, async (tx) => {
    const dataRows = await tx.execute<AdminInstanceRow>(sql`
      SELECT
        ia.instance_id::text                                        AS instance_id,
        ia.tool                                                     AS tool,
        ia.display_name                                             AS display_name,
        ia.raw_project_code                                         AS raw_project_code,
        ia.ts_start::text                                           AS ts_start,
        ia.ts_actual_end::text                                      AS ts_actual_end,
        ia.last_bearer_at::text                                     AS last_bearer_at,
        ia.client_platform                                          AS client_platform,
        ia.teammate_id::text                                        AS teammate_id,
        t.email                                                     AS teammate_email,
        t.display_name                                              AS teammate_display_name,
        ${instanceMetricColumns(window)}
      FROM instance_attestation ia
      JOIN teammate t ON t.id = ia.teammate_id
      WHERE t.region_id = ${region}::uuid
        ${filters}
      ORDER BY ia.ts_start DESC, ia.instance_id
      LIMIT ${query.limit} OFFSET ${query.offset}
    `)
    const totalRows = await tx.execute<{ total: string }>(sql`
      SELECT COUNT(*)::text AS total
      FROM instance_attestation ia
      JOIN teammate t ON t.id = ia.teammate_id
      WHERE t.region_id = ${region}::uuid
        ${filters}
    `)
    const toolRows = await tx.execute<{ tool: string }>(sql`
      SELECT DISTINCT ia.tool
      FROM instance_attestation ia
      JOIN teammate t ON t.id = ia.teammate_id
      WHERE t.region_id = ${region}::uuid
      ORDER BY ia.tool
    `)
    return {
      rows: [...dataRows],
      total: Number([...totalRows][0]?.total ?? 0),
      tools: [...toolRows].map((r) => r.tool),
    }
  })

  return {
    region,
    instances: rows.map((r) => ({
      ...projectInstanceRow(r, window),
      teammate_id: r.teammate_id,
      teammate_email: r.teammate_email,
      teammate_display_name: r.teammate_display_name,
      client_platform: r.client_platform,
    })),
    total,
    tools,
    limit: query.limit,
    offset: query.offset,
  }
})
