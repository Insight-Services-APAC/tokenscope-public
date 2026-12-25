import { createError, defineEventHandler, getValidatedQuery } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../../auth/rbac'
import { allocationScopePredicate } from '../../../../auth/allocation-scope'
import { withRequestRls } from '../../../../db/request-rls'
import { InboxListQuery } from '../../../../../shared/schemas/inbox'
import { isAdminRole, isPlatformAdmin } from '../../../../../shared/auth/roles'
import {
  INBOX_CATEGORY_GROUPS,
  inboxCategoryGroup,
  type InboxCategoryGroup,
} from '../../../../../shared/inbox/categories'
import {
  CURSOR_SELECT_SQL,
  ackStateSql,
  cursorSql,
  kindFiltersSql,
  parseInboxCursor,
  type InboxCursor,
} from '../../../../inbox/filters'
import { managedProjectIds, narrowBudgetEndingItem, projectTargets } from '../../../../inbox/narrow-lines'

interface InboxRow extends Record<string, unknown> {
  id: string
  category: string
  severity: string
  subject: string
  body: unknown
  related_entity_kind: string | null
  related_entity_id: string | null
  ack_state: string
  ack_at: string | null
  created_at: string
  target_allocation_id: string | null
  target_project_code: string | null
  target_device_name: string | null
  page_cursor: string
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const query = await getValidatedQuery(event, (data) => InboxListQuery.parse(data))

  const ackStateFilter = ackStateSql(query.ack_state)
  const kindFilters = kindFiltersSql(query)
  let cursor: InboxCursor | null = null
  if (query.cursor !== undefined) {
    cursor = parseInboxCursor(query.cursor)
    if (!cursor) throw createError({ statusCode: 400, statusMessage: 'Invalid inbox cursor' })
  }

  const adminAnyRegion = isPlatformAdmin(session.role)
  const adminRegionId =
    session.role === 'admin' && typeof session.regionId === 'string' && session.regionId !== ''
      ? session.regionId
      : null

  const { rows, total: totalRows, counts } = await withRequestRls(event, async (tx) => ({
    rows: await tx.execute<InboxRow>(sql`
      SELECT
        i.id::text AS id, i.category, i.severity, i.subject, i.body,
        i.related_entity_kind,
        i.related_entity_id::text AS related_entity_id,
        i.ack_state, i.ack_at::text AS ack_at,
        i.created_at::text AS created_at,
        target_alloc.allocation_id AS target_allocation_id,
        target_proj.code AS target_project_code,
        target_dev.display_name AS target_device_name,
        ${CURSOR_SELECT_SQL} AS page_cursor
      FROM inbox_item i
      LEFT JOIN LATERAL (
        SELECT al.id::text AS allocation_id
          FROM allocation al
         WHERE al.scope_type = 'project'
           AND al.scope_id = i.related_entity_id
           AND al.allocation_kind = 'baseline'
           AND al.effective @> CURRENT_TIMESTAMP
           AND (
             (
               current_setting('app.user_role', true) IN ('manager', 'admin', 'global-finops')
               AND ${allocationScopePredicate('al')}
             )
             OR EXISTS (
               SELECT 1 FROM project_assignment pa
               WHERE pa.project_id = al.scope_id
                 AND pa.teammate_id = ${session.teammateId}::uuid
                 AND pa.role = 'manager'
                 AND pa.effective @> now()
             )
           )
         ORDER BY lower(al.effective) DESC
         LIMIT 1
      ) target_alloc ON i.related_entity_kind = 'project'
      LEFT JOIN LATERAL (
        SELECT p.code
          FROM project p
         WHERE p.id = i.related_entity_id
           AND (
             EXISTS (
               SELECT 1 FROM project_assignment pa
               WHERE pa.project_id = p.id
                 AND pa.teammate_id = ${session.teammateId}::uuid
                 AND pa.effective @> now()
             )
             OR EXISTS (
               SELECT 1 FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id
               WHERE co.org_unit_id = p.cost_owning_unit_id AND bu.is_cost_owning_unit AND bu.retired_at IS NULL
                 AND co.teammate_id = ${session.teammateId}::uuid
                 AND co.revoked_at IS NULL
             )
             OR ${adminAnyRegion}::boolean
             OR p.region_id = ${adminRegionId}::uuid
           )
         LIMIT 1
      ) target_proj ON i.related_entity_kind = 'project'
      LEFT JOIN instance_attestation target_dev
        ON i.related_entity_kind = 'instance'
       AND target_dev.instance_id = i.related_entity_id
       AND target_dev.teammate_id = ${session.teammateId}::uuid
      WHERE i.recipient_teammate_id = ${session.teammateId}::uuid
        AND ${ackStateFilter}
        ${kindFilters}
        ${cursorSql(cursor)}
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT ${query.limit + 1}
    `),
    total: await tx.execute<{ n: string }>(sql`
      SELECT count(*)::text AS n
      FROM inbox_item i
      WHERE i.recipient_teammate_id = ${session.teammateId}::uuid
        AND ${ackStateFilter}
        ${kindFilters}
    `),
    counts: await tx.execute<{ category: string; n: string }>(sql`
      SELECT i.category, count(*)::text AS n
      FROM inbox_item i
      WHERE i.recipient_teammate_id = ${session.teammateId}::uuid
        AND ${ackStateFilter}
        ${kindFiltersSql({ severity: query.severity })}
      GROUP BY i.category
    `),
  }))

  const groupCounts = Object.fromEntries(INBOX_CATEGORY_GROUPS.map((g) => [g, 0])) as Record<InboxCategoryGroup, number>
  for (const r of counts) groupCounts[inboxCategoryGroup(r.category)] += Number(r.n)

  const hasMore = rows.length > query.limit
  const page = hasMore ? rows.slice(0, query.limit) : [...rows]
  const total = Number(totalRows[0]?.n ?? 0)
  const nextCursor = hasMore ? (page[page.length - 1]?.page_cursor ?? null) : null
  const hasGrouped = page.some((r) => r.category === 'budget-ending')
  const managed = hasGrouped ? await withRequestRls(event, (tx) => managedProjectIds(tx, session.teammateId)) : new Set<string>()
  const narrowed = page.map(({ page_cursor: _c, ...rest }) => narrowBudgetEndingItem(rest, managed))
  const moved = narrowed.filter((n, i) => n.related_entity_id !== null && n.related_entity_id !== page[i]!.related_entity_id)
  const targets = moved.length > 0
    ? await withRequestRls(event, (tx) => projectTargets(tx, session.teammateId, moved.map((n) => n.related_entity_id!)))
    : new Map<string, { code: string; allocationId: string | null }>()
  const items = narrowed.map((n) => {
    const to = moved.includes(n) ? targets.get(n.related_entity_id!) : undefined
    return to ? { ...n, target_project_code: to.code, target_allocation_id: to.allocationId } : n
  })
  return { items, total, next_cursor: nextCursor, group_counts: groupCounts, viewer_is_admin: isAdminRole(session.role) }
})
