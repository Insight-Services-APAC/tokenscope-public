import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import type { SystemClientRow } from '../../../../../shared/system-access/types'

interface Row extends Record<string, unknown> {
  id: string
  name: string
  description: string | null
  token_hint: string
  scope_kind: 'regions' | 'projects'
  regions: SystemClientRow['regions'] | null
  projects: SystemClientRow['projects'] | null
  rate_limit_per_minute: number
  created_at: string
  created_by_name: string | null
  revoked_at: string | null
  last_used_at: string | null
}

// why(rbac): a system identity reads across regions, so only a platform admin lists, creates or revokes one. The token hash never leaves the database.
export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const rows = await withRequestRls(event, (tx) =>
    tx.execute<Row>(sql`
      SELECT c.id::text AS id, c.name, c.description, c.token_hint, c.scope_kind,
             (SELECT jsonb_agg(jsonb_build_object('id', r.id, 'code', r.code, 'display_name', r.display_name) ORDER BY r.code)
                FROM region r WHERE r.id = ANY(c.region_ids)) AS regions,
             (SELECT jsonb_agg(jsonb_build_object('id', p.id, 'code', p.code, 'display_name', p.display_name) ORDER BY p.code)
                FROM project p WHERE p.id = ANY(c.project_ids)) AS projects,
             c.rate_limit_per_minute,
             to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
             COALESCE(t.display_name, t.email) AS created_by_name,
             to_char(c.revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS revoked_at,
             to_char(c.last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_used_at
        FROM system_client c
        LEFT JOIN teammate t ON t.id = c.created_by
       ORDER BY (c.revoked_at IS NULL) DESC, c.created_at DESC`),
  )
  const clients: SystemClientRow[] = [...rows].map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    token_hint: r.token_hint,
    scope_kind: r.scope_kind,
    regions: r.regions ?? [],
    projects: r.projects ?? [],
    rate_limit_per_minute: r.rate_limit_per_minute,
    created_at: r.created_at,
    created_by_name: r.created_by_name,
    revoked_at: r.revoked_at,
    last_used_at: r.last_used_at,
  }))
  return { clients }
})
