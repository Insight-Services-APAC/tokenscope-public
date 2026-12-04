import type { BootDb } from './boot-sql'
import { RLS_BOOTSTRAP_TABLE_NAMES } from '../scripts/rls-roles'

export interface TablePosture {
  relname: string
  enabled: boolean
  forced: boolean
}

// why(rls): relrowsecurity alone binds a non-owner; relforcerowsecurity only adds the owner, and a partition is born false/false whatever its parent is.
export async function readPosture(sql: BootDb): Promise<TablePosture[]> {
  return await sql<TablePosture[]>`
    SELECT c.relname::text AS relname,
           c.relrowsecurity      AS enabled,
           c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
     ORDER BY c.relname
  `
}

export interface BindingHazards {
  bootstrapStillEnabled: string[]
  bindingUnvetted: string[]
}

export function bindingHazards(posture: readonly TablePosture[]): BindingHazards {
  const byName = new Map(posture.map((t) => [t.relname, t]))
  return {
    bootstrapStillEnabled: RLS_BOOTSTRAP_TABLE_NAMES.filter((t) => byName.get(t)?.enabled),
    bindingUnvetted: posture.filter((t) => t.enabled && !t.forced).map((t) => t.relname),
  }
}

export function hasBindingHazard(h: BindingHazards): boolean {
  return h.bootstrapStillEnabled.length > 0 || h.bindingUnvetted.length > 0
}

export const GATE_TAG = '[assert-runtime-rls-safe]'

export function refusalMessage(h: BindingHazards): string {
  const lines = [
    `${GATE_TAG} REFUSING TO START — TOKENSCOPE_APP_DATABASE_URL is set, so the runtime pools would connect as the non-owner role, but the schema is not ready for that.`,
  ]
  if (h.bootstrapStillEnabled.length > 0) {
    lines.push(
      `  · design §5 — bootstrap table(s) ${h.bootstrapStillEnabled.join(', ')} are still RLS-ENABLED. ${BOOTSTRAP_ENABLED_CONSEQUENCE}`,
    )
  }
  if (h.bindingUnvetted.length > 0) {
    lines.push(
      `  · design §7 — table(s) ${h.bindingUnvetted.join(', ')} are ENABLED but not FORCEd. ${UNVETTED_CONSEQUENCE}`,
    )
  }
  lines.push(
    'Boot is refused rather than served: the previous revision keeps running, where booting this one would stop the emit fleet against a deploy that reports healthy.',
    'To proceed, either run the cutover sweep (set runRlsCutoverSweep=true for one deploy) so these tables are DISABLEd, or unset useAppRoleAtRuntime until they are.',
  )
  return lines.join('\n')
}

export interface ServerIdentity {
  database: string
  address: string | null
  port: number | null
  user: string
}

export async function readServerIdentity(sql: BootDb): Promise<ServerIdentity> {
  const [row] = await sql<{ database: string; address: string | null; port: number | null; user: string }[]>`
    SELECT current_database()::text     AS database,
           inet_server_addr()::text     AS address,
           inet_server_port()           AS port,
           current_user::text           AS user
  `
  if (!row) throw new Error('the server returned no identity row')
  return row
}

export function identityMismatch(owner: ServerIdentity, app: ServerIdentity): string[] {
  const differences: string[] = []
  if (owner.database !== app.database) {
    differences.push(`database (owner sees '${owner.database}', the app credential reaches '${app.database}')`)
  }
  if (owner.address === null || app.address === null) {
    differences.push(
      `server address could not be compared (owner ${owner.address ?? 'NULL'}, app ${app.address ?? 'NULL'} — a NULL means a unix socket). ` +
        'Both urls must be TCP for the two to be shown to reach the same server, and an unverifiable pair is not a verified one',
    )
  } else if (owner.address !== app.address) {
    differences.push(`server address (owner '${owner.address}', app '${app.address}')`)
  }
  if (owner.port === null || app.port === null) {
    differences.push(`server port could not be compared (owner ${owner.port ?? 'NULL'}, app ${app.port ?? 'NULL'})`)
  } else if (owner.port !== app.port) {
    differences.push(`server port (owner ${owner.port}, app ${app.port})`)
  }
  return differences
}

export interface BindingPrivileges {
  superuser: boolean
  bypassRls: boolean
  ownedTables: number
}

// why(rls): a SUPERUSER, BYPASSRLS or table-owning role skips every policy, so binding the runtime to it enforces nothing.
export async function readBindingPrivileges(sql: BootDb): Promise<BindingPrivileges> {
  const [row] = await sql<{ superuser: boolean; bypass_rls: boolean; owned: number }[]>`
    SELECT r.rolsuper      AS superuser,
           r.rolbypassrls  AS bypass_rls,
           (SELECT count(*)::int
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relkind IN ('r', 'p')
               AND pg_has_role(current_user, c.relowner, 'USAGE')) AS owned
      FROM pg_roles r
     WHERE r.rolname = current_user
  `
  if (!row) throw new Error('the server returned no role row for current_user')
  return { superuser: row.superuser, bypassRls: row.bypass_rls, ownedTables: row.owned }
}

export function bypassReasons(p: BindingPrivileges, roleName: string): string[] {
  const reasons: string[] = []
  if (p.superuser) {
    reasons.push(
      `'${roleName}' is a SUPERUSER, which bypasses row-level security unconditionally — FORCE does not bind it either`,
    )
  }
  if (p.bypassRls) {
    reasons.push(
      `'${roleName}' carries BYPASSRLS, the attribute whose whole purpose is to skip policies — FORCE does not bind it either`,
    )
  }
  if (p.ownedTables > 0) {
    reasons.push(
      `'${roleName}' holds the OWNER's privileges on ${p.ownedTables} table(s) in public (directly or by inheritance), and an owner bypasses RLS on every table that is not FORCEd — which today is all of them`,
    )
  }
  return reasons
}

export async function assertRuntimeRlsSafe(sql: BootDb): Promise<void> {
  const hazards = bindingHazards(await readPosture(sql))
  if (hasBindingHazard(hazards)) throw new Error(refusalMessage(hazards))
  console.warn(
    `${GATE_TAG} posture is safe: every bootstrap table is DISABLEd and no RLS-enabled table binds the app un-FORCEd. Checking that the runtime url reaches this same database...`,
  )
}

export const BOOTSTRAP_ENABLED_CONSEQUENCE =
  'A non-owner is bound by ENABLE alone, so the bearer lookup and /setup/redeem return zero rows and every device fails to authenticate.'

export const UNVETTED_CONSEQUENCE =
  'A non-owner is bound by ENABLE alone, so these filter the app the instant it connects as the role — before any phase has fixed their policy blockers (design §7).'
