import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { OverviewNeed } from '../../shared/admin/overview'
import { ROLES, roleLabel } from '../../shared/auth/roles'
import { canModifyHolderOf } from '../auth/admin-guards'

type Db = PostgresJsDatabase<typeof schema>

interface UntiedRow extends Record<string, unknown> {
  name: string
  email: string
  region_id: string
  role: string | null
  report_access: boolean
  project_managers_list: boolean
  manages: string[] | null
  owns: string[] | null
  owns_region: string | null
}

// why(security): a person known only from a bill who holds a right; whoever has that address at the first sign-in would get it. Rights given today are tied to an account first, so these are older ones.
// why(rbac): a region admin sees only the rights they can take back: a role by the person's region, a project or a unit by its own region, never report access or the Project managers list. Written in the SQL because RLS does not run for this connection.
async function untiedHolders(db: Db, regionId: string | null, now: string): Promise<UntiedRow[]> {
  const orgWide = regionId === null ? sql`TRUE` : sql`FALSE`
  const inRegion = (column: SQL) => (regionId === null ? sql`TRUE` : sql`${column}::text = ${regionId}`)
  const roles = ROLES.filter((r) => r !== 'developer' && canModifyHolderOf(regionId === null ? 'platform-admin' : 'admin', r))
  return [
    ...(await db.execute<UntiedRow>(sql`
      SELECT * FROM (
        SELECT COALESCE(t.display_name, t.email) AS name, t.email, t.region_id::text AS region_id,
               CASE WHEN t.role = ANY(${sql.param([...roles])}::text[]) AND ${inRegion(sql`t.region_id`)} THEN t.role END AS role,
               ${orgWide} AND EXISTS (SELECT 1 FROM report_access_grant g WHERE g.teammate_id = t.id AND g.revoked_at IS NULL
                         AND (g.expires_at IS NULL OR g.expires_at > ${now}::timestamptz)) AS report_access,
               ${orgWide} AND EXISTS (SELECT 1 FROM project_manager_grant m WHERE m.teammate_id = t.id AND m.revoked_at IS NULL) AS project_managers_list,
               (SELECT array_agg(DISTINCT p.display_name ORDER BY p.display_name) FROM project_assignment a JOIN project p ON p.id = a.project_id
                 WHERE a.teammate_id = t.id AND a.role = 'manager' AND a.effective @> ${now}::timestamptz AND ${inRegion(sql`p.region_id`)}) AS manages,
               o.owns, o.owns_region
          FROM teammate t
          CROSS JOIN LATERAL (
            SELECT array_agg(DISTINCT u.display_name ORDER BY u.display_name) AS owns, min(u.region_id::text) AS owns_region
              FROM cou_owner co JOIN org_unit u ON u.id = co.org_unit_id
             WHERE co.teammate_id = t.id AND co.revoked_at IS NULL AND u.retired_at IS NULL AND ${inRegion(sql`u.region_id`)}) o
         WHERE t.entra_oid LIKE 'bill:%' AND NOT t.provisional AND t.is_active
      ) x
      WHERE x.role IS NOT NULL OR x.report_access OR x.project_managers_list OR x.manages IS NOT NULL OR x.owns IS NOT NULL
      ORDER BY x.name, x.email`)),
  ]
}

function rightsOf(r: UntiedRow): string {
  return [
    ...(r.role ? [roleLabel(r.role)] : []),
    ...(r.owns ?? []).map((u) => `owner of ${u}`),
    ...(r.report_access ? ['report access'] : []),
    ...(r.project_managers_list ? ['on the Project managers list'] : []),
    ...((r.manages?.length ?? 0) > 2 ? [`manager of ${r.manages!.length} projects`] : (r.manages ?? []).map((p) => `manager of ${p}`)),
  ].join(', ')
}

function pageOf(r: UntiedRow, orgWide: boolean): string {
  if (r.role) return `/admin/users?region=${r.region_id}&q=${encodeURIComponent(r.email)}`
  if (r.owns) return `/admin/regions/${r.owns_region}`
  if (r.report_access) return '/admin/policies/report-access'
  if (r.project_managers_list) return '/admin/project-managers'
  // why(invariant): the project list opens on the viewer's own region, and an Admin's row counts projects of every region.
  return orgWide ? '/admin/projects?region=all' : '/admin/projects'
}

export async function untiedRightsNeed(db: Db, regionId: string | null, now: string): Promise<OverviewNeed | null> {
  const rows = await untiedHolders(db, regionId, now)
  const first = rows[0]
  if (!first) return null
  return {
    key: 'untied-rights',
    label: rows.length === 1
      ? '1 person has a role or access but has never signed in'
      : `${rows.length} people have a role or access but have never signed in`,
    detail: `${first.name}: ${rightsOf(first)}${rows.length > 1 ? `, and ${rows.length - 1} more` : ''}. Take it back, then give it again if it is right: that ties it to their own account.`,
    count: rows.length,
    action: { label: 'Open', to: pageOf(first, regionId === null) },
  }
}
