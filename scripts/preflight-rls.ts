// why(invariant): the runtime image has no server/ or shared/, so this boot-time probe and its imports live under scripts/ and run nothing at top level
import { sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { consola } from 'consola'
import { createDbClient } from '../drizzle/connect'
import { RLS_APP_ROLE, AZURE_PG_ADMIN_ROLE, CREATEROLE_VIA_SET_ROLE_SQL } from './rls-roles'

export { RLS_APP_ROLE, AZURE_PG_ADMIN_ROLE }

export type ProvisionBasis = 'superuser' | 'createrole' | 'set-role' | 'none'

export interface RlsProvisioningCapability {
  currentUser: string
  sessionUser: string
  isSuperuser: boolean
  canCreateRole: boolean
  canBypassRls: boolean
  azurePgAdmin: {
    rolePresent: boolean
    isMember: boolean | null
  }
  createRoleViaSetRole: string[]
  canProvisionRole: boolean
  provisionBasis: ProvisionBasis
}

export interface RlsAppRoleStatus {
  roleName: string
  exists: boolean
  canLogin: boolean | null
  isSuperuser: boolean | null
  canBypassRls: boolean | null
  inherits: boolean | null
  memberOf: string[]
  grants: RlsAppRoleGrants | null
}

export interface RlsAppRoleGrants {
  schemaUsage: boolean
  tablesTotal: number
  canSelect: number
  canInsert: number
  canUpdate: number
  canDelete: number
}

export interface RlsTablePosture {
  table: string
  rlsEnabled: boolean
  rlsForced: boolean
  policyCount: number
  owner: string
  currentUserOwns: boolean
  bootstrap: boolean
  policiesApply: boolean
}

export type ConnectionLane = 'owner' | 'app-role' | 'other'

export interface RlsConnectionPosture {
  currentUser: string
  lane: ConnectionLane
  ownedTables: number
  bypass: { superuser: boolean; bypassRls: boolean; owner: boolean }
}

export interface RlsPostureSummary {
  tablesReported: number
  rlsEnabled: number
  rlsForced: number
  policies: number
  policiesApply: number
  bootstrapStillEnabled: string[]
}

export interface RlsPostureReport {
  measuredAt: string
  capability: RlsProvisioningCapability
  appRole: RlsAppRoleStatus
  connection: RlsConnectionPosture
  summary: RlsPostureSummary
  tables: RlsTablePosture[]
  line: string
}

export interface RlsProbeDb {
  execute(query: SQL): Promise<Iterable<Record<string, unknown>>>
}

async function queryRows<T extends Record<string, unknown>>(
  db: RlsProbeDb,
  query: SQL,
): Promise<T[]> {
  return [...(await db.execute(query))] as T[]
}

export interface RlsProbeOptions {
  appRole?: string
  bootstrapTables?: readonly string[]
}

interface CapabilityRow extends Record<string, unknown> {
  current_user_name: string
  session_user_name: string
  is_superuser: boolean
  can_create_role: boolean
  can_bypass_rls: boolean
  azure_pg_admin_present: boolean
  azure_pg_admin_member: boolean | null
  create_role_via_set_role: string[]
}

// why(provider): read azure_pg_admin membership through a scalar subquery; a bare pg_has_role errors where that role does not exist.
const CAPABILITY_SQL = sql`
  SELECT current_user::text  AS current_user_name,
         session_user::text  AS session_user_name,
         r.rolsuper          AS is_superuser,
         r.rolcreaterole     AS can_create_role,
         r.rolbypassrls      AS can_bypass_rls,
         (to_regrole(${AZURE_PG_ADMIN_ROLE}) IS NOT NULL) AS azure_pg_admin_present,
         (SELECT pg_has_role(current_user, g.oid, 'MEMBER')
            FROM pg_roles g
           WHERE g.rolname = ${AZURE_PG_ADMIN_ROLE}::name) AS azure_pg_admin_member,
         ARRAY(${sql.raw(CREATEROLE_VIA_SET_ROLE_SQL)}) AS create_role_via_set_role
    FROM pg_roles r
   WHERE r.rolname = current_user
`

interface AppRoleRow extends Record<string, unknown> {
  can_login: boolean
  is_superuser: boolean
  can_bypass_rls: boolean
  inherits: boolean
  member_of: string[]
}

const appRoleSql = (appRole: string): SQL => sql`
  SELECT r.rolcanlogin  AS can_login,
         r.rolsuper     AS is_superuser,
         r.rolbypassrls AS can_bypass_rls,
         r.rolinherit   AS inherits,
         ARRAY(
           SELECT g.rolname::text
             FROM pg_auth_members m
             JOIN pg_roles g ON g.oid = m.roleid
            WHERE m.member = r.oid
            ORDER BY 1
         ) AS member_of
    FROM pg_roles r
   WHERE r.rolname = ${appRole}::name
`

interface GrantsRow extends Record<string, unknown> {
  schema_usage: boolean
  tables_total: number
  can_select: number
  can_insert: number
  can_update: number
  can_delete: number
}

const grantsSql = (appRole: string): SQL => sql`
  SELECT has_schema_privilege(${appRole}::name, 'public', 'USAGE') AS schema_usage,
         count(*)::int AS tables_total,
         count(*) FILTER (WHERE has_table_privilege(${appRole}::name, c.oid, 'SELECT'))::int AS can_select,
         count(*) FILTER (WHERE has_table_privilege(${appRole}::name, c.oid, 'INSERT'))::int AS can_insert,
         count(*) FILTER (WHERE has_table_privilege(${appRole}::name, c.oid, 'UPDATE'))::int AS can_update,
         count(*) FILTER (WHERE has_table_privilege(${appRole}::name, c.oid, 'DELETE'))::int AS can_delete
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
`

interface TableRow extends Record<string, unknown> {
  table_name: string
  rls_enabled: boolean
  rls_forced: boolean
  policy_count: number
  table_owner: string
  current_user_owns: boolean
}

// why(rls): pg_has_role(..., 'USAGE') not relowner equality, because a role granted the owner role bypasses RLS as the owner does
const TABLES_SQL = sql`
  SELECT c.relname::text                  AS table_name,
         c.relrowsecurity                 AS rls_enabled,
         c.relforcerowsecurity            AS rls_forced,
         pg_get_userbyid(c.relowner)::text AS table_owner,
         pg_has_role(current_user, c.relowner, 'USAGE') AS current_user_owns,
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policy_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
   ORDER BY c.relname
`

function basisFor(cap: {
  isSuperuser: boolean
  canCreateRole: boolean
  createRoleViaSetRole: string[]
}): ProvisionBasis {
  if (cap.isSuperuser) return 'superuser'
  if (cap.canCreateRole) return 'createrole'
  if (cap.createRoleViaSetRole.length > 0) return 'set-role'
  return 'none'
}

// why(rls): a non-owner is filtered once RLS is enabled, FORCE only matters to the owner, and superuser or BYPASSRLS is never filtered
function policiesApplyTo(
  table: { rlsEnabled: boolean; rlsForced: boolean; currentUserOwns: boolean },
  bypass: { superuser: boolean; bypassRls: boolean },
): boolean {
  if (!table.rlsEnabled) return false
  if (bypass.superuser || bypass.bypassRls) return false
  if (table.currentUserOwns && !table.rlsForced) return false
  return true
}

export async function probeRlsPosture(
  db: RlsProbeDb,
  options: RlsProbeOptions = {},
): Promise<RlsPostureReport> {
  const appRoleName = options.appRole ?? RLS_APP_ROLE
  const bootstrap = new Set(options.bootstrapTables ?? [])

  const [capRow] = await queryRows<CapabilityRow>(db, CAPABILITY_SQL)
  if (!capRow) {
    throw new Error('rls posture probe: pg_roles has no row for current_user')
  }
  const capability: RlsProvisioningCapability = {
    currentUser: capRow.current_user_name,
    sessionUser: capRow.session_user_name,
    isSuperuser: capRow.is_superuser,
    canCreateRole: capRow.can_create_role,
    canBypassRls: capRow.can_bypass_rls,
    azurePgAdmin: {
      rolePresent: capRow.azure_pg_admin_present,
      isMember: capRow.azure_pg_admin_present ? (capRow.azure_pg_admin_member ?? false) : null,
    },
    createRoleViaSetRole: capRow.create_role_via_set_role ?? [],
    canProvisionRole: false,
    provisionBasis: 'none',
  }
  capability.provisionBasis = basisFor(capability)
  capability.canProvisionRole = capability.provisionBasis !== 'none'

  const [appRow] = await queryRows<AppRoleRow>(db, appRoleSql(appRoleName))
  let grants: RlsAppRoleGrants | null = null
  if (appRow) {
    const [g] = await queryRows<GrantsRow>(db, grantsSql(appRoleName))
    if (g) {
      grants = {
        schemaUsage: g.schema_usage,
        tablesTotal: g.tables_total,
        canSelect: g.can_select,
        canInsert: g.can_insert,
        canUpdate: g.can_update,
        canDelete: g.can_delete,
      }
    }
  }
  const appRole: RlsAppRoleStatus = {
    roleName: appRoleName,
    exists: Boolean(appRow),
    canLogin: appRow ? appRow.can_login : null,
    isSuperuser: appRow ? appRow.is_superuser : null,
    canBypassRls: appRow ? appRow.can_bypass_rls : null,
    inherits: appRow ? appRow.inherits : null,
    memberOf: appRow?.member_of ?? [],
    grants,
  }

  const roleBypass = { superuser: capability.isSuperuser, bypassRls: capability.canBypassRls }

  const allTables = await queryRows<TableRow>(db, TABLES_SQL)
  const tables: RlsTablePosture[] = allTables
    .filter((r) => r.rls_enabled || r.policy_count > 0 || bootstrap.has(r.table_name))
    .map((r) => {
      const shape = {
        rlsEnabled: r.rls_enabled,
        rlsForced: r.rls_forced,
        currentUserOwns: r.current_user_owns,
      }
      return {
        table: r.table_name,
        ...shape,
        policyCount: r.policy_count,
        owner: r.table_owner,
        bootstrap: bootstrap.has(r.table_name),
        policiesApply: policiesApplyTo(shape, roleBypass),
      }
    })

  const ownedTables = tables.filter((t) => t.currentUserOwns).length
  const lane: ConnectionLane =
    capability.currentUser === appRoleName ? 'app-role' : ownedTables > 0 ? 'owner' : 'other'

  const connection: RlsConnectionPosture = {
    currentUser: capability.currentUser,
    lane,
    ownedTables,
    bypass: { ...roleBypass, owner: ownedTables > 0 },
  }

  const summary: RlsPostureSummary = {
    tablesReported: tables.length,
    rlsEnabled: tables.filter((t) => t.rlsEnabled).length,
    rlsForced: tables.filter((t) => t.rlsForced).length,
    policies: tables.reduce((n, t) => n + t.policyCount, 0),
    policiesApply: tables.filter((t) => t.policiesApply).length,
    bootstrapStillEnabled: tables.filter((t) => t.bootstrap && t.rlsEnabled).map((t) => t.table),
  }

  const measured = {
    measuredAt: new Date().toISOString(),
    capability,
    appRole,
    connection,
    summary,
    tables,
  }
  return { ...measured, line: formatRlsPostureLine(measured) }
}

export function formatRlsPostureLine(report: Omit<RlsPostureReport, 'line'>): string {
  const { summary, connection, appRole, capability } = report
  const roleState = !appRole.exists
    ? 'absent'
    : appRole.canLogin
      ? 'present (LOGIN)'
      : 'present (NOLOGIN)'
  const basis =
    capability.provisionBasis === 'set-role'
      ? `set-role ${capability.createRoleViaSetRole.join('/')}`
      : capability.provisionBasis
  const parts = [
    `${connection.lane}-connection as '${connection.currentUser}'`,
    `${summary.rlsForced}/${summary.rlsEnabled} forced`,
    `${summary.policiesApply}/${summary.rlsEnabled} enforced`,
    `${summary.policies} policies`,
    `app-role '${appRole.roleName}' ${roleState}`,
    `can-create-role=${capability.canProvisionRole ? 'yes' : 'no'} (${basis})`,
  ]
  if (summary.bootstrapStillEnabled.length > 0) {
    parts.push(`bootstrap-still-enabled=${summary.bootstrapStillEnabled.length}`)
  }
  return `rls: ${parts.join(', ')}`
}

const POSTURE_PROBE_BUDGET_MS = Number(process.env.TOKENSCOPE_RLS_POSTURE_BUDGET_MS) || 12_000

const BOOT_LINE_SUFFIX =
  ' (measured BEFORE migrations; /api/v1/admin/diagnostics/rls-posture is live)'

export async function reportRlsPostureAtBoot(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.log(line),
): Promise<string | null> {
  const url = env.DATABASE_URL
  if (!url) {
    log('[preflight] rls: skipped (DATABASE_URL unset)')
    return null
  }
  let client: ReturnType<typeof createDbClient> | null = null
  try {
    client = createDbClient(url, {
      max: 1,
      idle_timeout: 5,
      connect_timeout: 10,
      connection: { TimeZone: 'UTC', statement_timeout: 10_000 },
    })
    const report = await Promise.race([
      probeRlsPosture(drizzle(client)),
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error(`posture probe exceeded ${POSTURE_PROBE_BUDGET_MS / 1000}s`)),
          POSTURE_PROBE_BUDGET_MS,
        ).unref(),
      ),
    ])
    const line = report.line + BOOT_LINE_SUFFIX
    log(`[preflight] ${line}`)
    return line
  } catch (err) {
    consola.warn('[preflight] rls: posture probe unavailable (non-fatal; boot continues)', err)
    return null
  } finally {
    await client?.end({ timeout: 5 }).catch(() => undefined)
  }
}
