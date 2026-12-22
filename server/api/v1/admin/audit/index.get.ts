import { defineEventHandler } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { isRealUtcDay } from '../../../../../shared/schemas/activity'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { auditRegionScopeClause } from '../../../../utils/audit-scope'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { shortResourceIds } from '../../../../../shared/agent-cost/types'
import {
  AUDIT_AREAS,
  AUTOMATIC_EVENT_TYPES,
  AUDIT_EVENT_CATALOG,
  auditEventTypesInArea,
  redactAuditPayload,
  type AuditArea,
} from '../../../../../shared/audit/event-catalog'

const Query = z.object({
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
  before: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:\d{2})?)?\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    .refine((v) => {
      const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(v)
      return !!m && isRealUtcDay(m[1]!) && Number(m[2]) <= 23 && Number(m[3]) <= 59 && Number(m[4]) <= 59
    }, { message: 'not a real timestamp' })
    .optional(),
  eventType: z.string().max(120).optional(),
  actorTeammateId: z.string().uuid().optional(),
  actorSystem: z.string().max(120).optional(),
  subjectKind: z.string().max(60).optional(),
  since: z.string().datetime().optional(),
  until: z.string().datetime().optional(),
  mode: z.enum(['people', 'automatic', 'all']).default('all'),
  area: z.string().max(40).optional(),
  countCap: z.coerce.number().int().positive().max(100000).optional(),
})

interface Row extends Record<string, unknown> {
  id: string
  event_type: string
  actor_teammate_id: string | null
  actor_email: string | null
  actor_system: string | null
  actor_name: string | null
  automatic: boolean
  subject_name: string | null
  impersonator_oid: string | null
  subject_kind: string | null
  subject_id: string | null
  payload: unknown
  ts_recorded: string
  cursor_ts: string
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const query = await getValidated(event, Query)

  const eventTypeClause = query.eventType
    ? sql`AND ae.event_type = ${query.eventType}`
    : sql``
  const actorClause = query.actorTeammateId
    ? sql`AND ae.actor_teammate_id = ${query.actorTeammateId}::uuid`
    : sql``
  const actorSystemClause = query.actorSystem
    ? sql`AND ae.actor_teammate_id IS NULL AND ae.actor_system = ${query.actorSystem}`
    : sql``
  const subjectKindClause = query.subjectKind
    ? sql`AND ae.subject_kind = ${query.subjectKind}`
    : sql``
  const sinceClause = query.since
    ? sql`AND ae.ts_recorded >= ${query.since}::timestamptz`
    : sql``
  const untilClause = query.until
    ? sql`AND ae.ts_recorded < ${query.until}::timestamptz`
    : sql``
  const regionScopeClause = auditRegionScopeClause(session)
  const [beforeTs, beforeId] = query.before ? query.before.split('|') : [null, null]
  const beforeClause = beforeTs
    ? sql`AND (ae.ts_recorded, ae.id) < (${beforeTs}::timestamptz, ${beforeId}::uuid)`
    : sql``

  // why(security): this is a display split, not an access rule; the region boundary is regionScopeClause alone.
  const automaticTypes = sql.param([...AUTOMATIC_EVENT_TYPES])
  const automaticExpr = sql`(ae.actor_teammate_id IS NULL OR ae.event_type = ANY(${automaticTypes}::text[]))`
  const modeClause =
    query.mode === 'people' ? sql`AND NOT ${automaticExpr}` : query.mode === 'automatic' ? sql`AND ${automaticExpr}` : sql``
  let areaClause = sql``
  if (query.area === 'other') {
    areaClause = sql`AND ae.event_type <> ALL(${sql.param(Object.keys(AUDIT_EVENT_CATALOG))}::text[])`
  } else if (query.area && (AUDIT_AREAS as readonly string[]).includes(query.area)) {
    areaClause = sql`AND ae.event_type = ANY(${sql.param(auditEventTypesInArea(query.area as AuditArea))}::text[])`
  }

  // why(rls): data and COUNT share one withRequestRls transaction so both see the same region GUC.
  const { rows, total } = await withRequestRls(event, async (tx) => {
    const dataRows = await tx.execute<Row>(sql`
      SELECT ae.id::text AS id,
             ae.event_type,
             ae.actor_teammate_id::text AS actor_teammate_id,
             ta.email AS actor_email,
             ae.actor_system,
             CASE WHEN ${automaticExpr} THEN NULL ELSE COALESCE(ta.display_name, ta.email) END AS actor_name,
             ${automaticExpr} AS automatic,
             COALESCE(st.display_name, sp.display_name, so.display_name, sr.display_name,
                      CASE WHEN ${automaticExpr} THEN COALESCE(ta.display_name, ta.email) END) AS subject_name,
             ae.impersonator_oid,
             ae.subject_kind,
             ae.subject_id::text AS subject_id,
             ae.payload,
             ae.ts_recorded,
             ae.ts_recorded::text AS cursor_ts
      FROM audit_event ae
      LEFT JOIN teammate ta ON ta.id = ae.actor_teammate_id
      LEFT JOIN teammate st ON ae.subject_kind = 'teammate' AND st.id = ae.subject_id
      LEFT JOIN project sp ON ae.subject_kind = 'project' AND sp.id = ae.subject_id
      LEFT JOIN org_unit so ON ae.subject_kind = 'org-unit' AND so.id = ae.subject_id
      LEFT JOIN region sr ON ae.subject_kind = 'region' AND sr.id = ae.subject_id
      WHERE TRUE
        ${eventTypeClause}
        ${actorClause}
        ${actorSystemClause}
        ${subjectKindClause}
        ${sinceClause}
        ${untilClause}
        ${modeClause}
        ${areaClause}
        ${regionScopeClause}
        ${beforeClause}
      ORDER BY ae.ts_recorded DESC, ae.id DESC
      LIMIT ${query.limit + 1} OFFSET ${query.offset}
    `)
    const capClause = query.countCap ? sql`LIMIT ${query.countCap + 1}` : sql``
    const countRows = await tx.execute<{ total: string }>(sql`
      SELECT COUNT(*)::text AS total
      FROM (
        SELECT 1
        FROM audit_event ae
        WHERE TRUE
          ${eventTypeClause}
          ${actorClause}
          ${actorSystemClause}
          ${subjectKindClause}
          ${sinceClause}
          ${untilClause}
          ${modeClause}
          ${areaClause}
          ${regionScopeClause}
        ${capClause}
      ) counted
    `)
    return {
      rows: [...dataRows],
      total: Number([...countRows][0]?.total ?? 0),
    }
  })

  const hasMore = rows.length > query.limit
  const shown = hasMore ? rows.slice(0, query.limit) : rows
  const last = shown[shown.length - 1]
  const nextCursor = hasMore && last ? `${last.cursor_ts}|${last.id}` : null

  const cap = query.countCap ?? null
  const totalCapped = cap != null && total > cap
  return {
    events: shown.map((r) => ({
      id: r.id,
      eventType: r.event_type,
      actorTeammateId: r.automatic ? null : r.actor_teammate_id,
      actorName: r.automatic ? null : r.actor_name,
      actorEmail: r.automatic ? null : r.actor_email,
      automatic: r.automatic,
      subjectName: r.subject_name,
      actorSystem: r.actor_system,
      impersonatorOid: r.impersonator_oid,
      subjectKind: r.subject_kind,
      subjectId: r.subject_id,
      payload: isPlatformAdmin(session.role) ? redactAuditPayload(r.payload) : shortResourceIds(redactAuditPayload(r.payload)),
      tsRecorded: r.ts_recorded,
    })),
    total: totalCapped ? cap! : total,
    totalCapped,
    nextCursor,
    limit: query.limit,
    offset: query.offset,
  }
})
