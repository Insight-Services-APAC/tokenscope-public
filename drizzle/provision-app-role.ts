import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import type postgres from 'postgres'
import { createDbClient } from './connect'
import { malformedConnectionUrl } from './connection-url'
import { bootDdl, pgCode, type BootDb, type PgErrorish } from './boot-sql'
import {
  RLS_APP_ROLE as APP_DB_ROLE,
  RLS_BOOTSTRAP_TABLE_NAMES,
  AZURE_PG_ADMIN_ROLE,
  CREATEROLE_VIA_SET_ROLE_SQL,
  RLS_PROVISION_LOCK_CLASS,
  RLS_PROVISION_LOCK_KEY,
} from '../scripts/rls-roles'

type Db = BootDb
type Tx = postgres.TransactionSql<Record<string, unknown>>

const TAG = '[provision-app-role]'
const { assertSafeIdentifier, execDdl } = bootDdl(TAG)

const DUPLICATE_OBJECT = '42710'

const EXIT_UNSAFE_TO_BOOT = 3

const PROVISION_BUDGET_MS = Number(process.env.TOKENSCOPE_PROVISION_BUDGET_MS) || 30_000
const CONNECT_TIMEOUT_S = 10

const PROBE_STATEMENT_TIMEOUT = '10s'
const POOL_STATEMENT_TIMEOUT = '10s'
const TX_STATEMENT_TIMEOUT = '15s'
const TX_LOCK_TIMEOUT = '5s'

const LOCK_WAIT = '15s'

const LOCK_WAIT_STATEMENT_TIMEOUT = '20s'

function serverAnswered(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as PgErrorish & { name?: string }
  return typeof e.severity === 'string' || e.name === 'PostgresError'
}

function isAuthFailure(code: string | undefined): boolean {
  return typeof code === 'string' && code.startsWith('28')
}

const MISSING_DATABASE = '3D000'

async function execSecretDdl(sql: Db, template: string, args: string[], label: string): Promise<void> {
  try {
    await execDdl(sql, template, args)
  } catch (err) {
    const code = pgCode(err)
    const sanitised = new Error(
      `${TAG} ${label} failed${code ? ` [SQLSTATE ${code}]` : ''} — the server message is suppressed because that statement carries the role's authentication material`,
    ) as Error & PgErrorish
    sanitised.code = code
    throw sanitised
  }
}

const SCRAM_ITERATIONS = 4096

function scramSha256Verifier(password: string): string {
  const salt = randomBytes(16)
  const saltedPassword = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, SCRAM_ITERATIONS, 32, 'sha256')
  const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest()
  const storedKey = createHash('sha256').update(clientKey).digest()
  const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest()
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString('base64')}$${storedKey.toString(
    'base64',
  )}:${serverKey.toString('base64')}`
}

function deriveAppUrl(ownerUrl: string, role: string, password: string): string {
  const u = new URL(ownerUrl)
  u.username = encodeURIComponent(role)
  u.password = encodeURIComponent(password)
  return u.toString()
}

type ProvisionBasis = 'superuser' | 'createrole' | 'set-role'

interface Capability {
  basis: ProvisionBasis
  setRoleTo: string | null
}

async function resolveProvisionBasis(sql: Db): Promise<Capability> {
  const [me] = await sql<{ me: string; issuper: boolean; cancreate: boolean }[]>`
    SELECT current_user::text AS me, r.rolsuper AS issuper, r.rolcreaterole AS cancreate
      FROM pg_roles r WHERE r.rolname = current_user
  `
  if (!me) throw new Error(`${TAG} pg_roles has no row for current_user — refusing to guess`)
  // why(rls): DATABASE_URL must stay the owner's login so migrations own their objects and default privileges cover them.
  if (me.me === APP_DB_ROLE) {
    throw new Error(
      `${TAG} DATABASE_URL connects as '${APP_DB_ROLE}' itself. That URL must stay the OWNER's: migrations have to own their objects, and this script's ALTER DEFAULT PRIVILEGES only covers objects created by the role that runs it.`,
    )
  }
  if (me.issuper) return { basis: 'superuser', setRoleTo: null }
  if (me.cancreate) return { basis: 'createrole', setRoleTo: null }

  const reachable = await sql.unsafe<{ rolname: string }[]>(CREATEROLE_VIA_SET_ROLE_SQL)
  const names = reachable.map((r) => r.rolname)
  if (names.length === 0) {
    throw new Error(
      `${TAG} '${me.me}' cannot create roles: it holds neither SUPERUSER nor CREATEROLE, and there is no role carrying either that it may SET ROLE to. ` +
        `On Azure Flexible Server that means the login is not an effective member of '${AZURE_PG_ADMIN_ROLE}' (a WITH SET FALSE grant reports as MEMBER but forbids the transition). ` +
        `/api/v1/admin/diagnostics/rls-posture reports the same verdict as provisionBasis.`,
    )
  }
  const chosen = names.includes(AZURE_PG_ADMIN_ROLE) ? AZURE_PG_ADMIN_ROLE : names[0]!
  assertSafeIdentifier(chosen, 'SET ROLE target')
  return { basis: 'set-role', setRoleTo: chosen }
}

interface RoleAttributes {
  exists: boolean
  issuper: boolean
  bypassrls: boolean
  inherits: boolean
}

async function readRoleAttributes(sql: Db): Promise<RoleAttributes> {
  const [row] = await sql<{ issuper: boolean; bypassrls: boolean; inherits: boolean }[]>`
    SELECT rolsuper AS issuper, rolbypassrls AS bypassrls, rolinherit AS inherits
      FROM pg_roles WHERE rolname = ${APP_DB_ROLE}
  `
  return {
    exists: Boolean(row),
    issuper: row?.issuper ?? false,
    bypassrls: row?.bypassrls ?? false,
    inherits: row?.inherits ?? false,
  }
}

async function assertNoOwnerPrivileges(sql: Db, when: string): Promise<void> {
  const owned = await sql<{ relname: string; owner: string; reach: string }[]>`
    WITH RECURSIVE reachable(roleid, can_set, by_inherit, by_set, by_admin) AS (
      SELECT m.roleid, (m.set_option OR m.admin_option),
             m.inherit_option, m.set_option, m.admin_option
        FROM pg_auth_members m
        JOIN pg_roles a ON a.oid = m.member
       WHERE a.rolname = ${APP_DB_ROLE}
         AND (m.inherit_option OR m.set_option OR m.admin_option)
      UNION
      SELECT m.roleid, (m.admin_option OR (m.set_option AND r.can_set)),
             r.by_inherit OR m.inherit_option,
             r.by_set     OR m.set_option,
             r.by_admin   OR m.admin_option
        FROM reachable r
        JOIN pg_auth_members m ON m.member = r.roleid
       WHERE m.inherit_option OR m.admin_option OR (m.set_option AND r.can_set)
    ),
    reach AS (
      SELECT roleid,
             bool_or(by_inherit) AS by_inherit,
             bool_or(by_set)     AS by_set,
             bool_or(by_admin)   AS by_admin
        FROM reachable GROUP BY roleid
    )
    SELECT c.relname::text AS relname,
           pg_get_userbyid(c.relowner)::text AS owner,
           CASE
             WHEN c.relowner = app.oid THEN 'OWNING IT OUTRIGHT'
             /*
              * The grant options that make it reachable, not a guess at which
              * one an operator would use — a chain can carry more than one, and
              * naming only the first is how this message came to say INHERIT
              * about a grant whose real route was SET ROLE.
              */
             ELSE array_to_string(ARRAY[]::text[]
                    || CASE WHEN r.by_inherit THEN ARRAY['INHERIT'] ELSE ARRAY[]::text[] END
                    || CASE WHEN r.by_set     THEN ARRAY['SET ROLE'] ELSE ARRAY[]::text[] END
                    || CASE WHEN r.by_admin   THEN ARRAY['ADMIN OPTION'] ELSE ARRAY[]::text[] END,
                  ' / ')
           END AS reach
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_roles app ON app.rolname = ${APP_DB_ROLE}
      LEFT JOIN reach r ON r.roleid = c.relowner
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       AND (c.relowner = app.oid OR r.roleid IS NOT NULL)
     ORDER BY 1 LIMIT 5
  `
  if (owned.length === 0) return
  const owners = [...new Set(owned.map((r) => r.owner))]
  const reaches = [...new Set(owned.map((r) => r.reach))]
  throw new Error(
    `${TAG} ${when}: role '${APP_DB_ROLE}' can reach the owner of ${owned
      .map((r) => r.relname)
      .join(', ')} (owner${owners.length > 1 ? 's' : ''} ${owners.join(', ')}) by ${reaches.join(' / ')}. ` +
      'An owner bypasses RLS unless the table is FORCEd, so this role would read the estate with every policy inert — a cutover that looks done and enforces nothing. ' +
      'INHERIT, SET and ADMIN are independent grant options and ANY of them is a bypass: a SET-only member runs `SET ROLE` first, an ADMIN-only member re-grants itself SET (both measured on PG 16.13). ' +
      `NOINHERIT does NOT clear it: PG 16 keeps INHERIT per GRANT and ALTER ROLE does not revisit existing memberships. Fix it with \`REVOKE ${owners.join(
        ', ',
      )} FROM ${APP_DB_ROLE}\` and re-run.`,
  )
}

// why(rls): the role must never be SUPERUSER, BYPASSRLS or INHERIT, or the policies stop binding it.
function attributeConvergenceClauses(current: RoleAttributes): string[] {
  const clauses = ['LOGIN', 'NOINHERIT']
  if (current.issuper) clauses.push('NOSUPERUSER')
  if (current.bypassrls) clauses.push('NOBYPASSRLS')
  return clauses
}

interface ProvisionReport {
  action: 'created' | 'updated'
  basis: ProvisionBasis
  setRoleTo: string | null
  passwordSet: boolean
}

interface ProvisionInput {
  verifier: string
  cap: Capability
  rotate: boolean
}

async function provision(tx: Tx, input: ProvisionInput): Promise<ProvisionReport> {
  const { verifier, cap, rotate } = input
  await tx.unsafe(`SET LOCAL statement_timeout = '${TX_STATEMENT_TIMEOUT}'`)
  await tx.unsafe(`SET LOCAL lock_timeout = '${TX_LOCK_TIMEOUT}'`)

  if (cap.setRoleTo) await execDdl(tx, 'SET LOCAL ROLE %I', [cap.setRoleTo])

  let action: 'created' | 'updated' = 'created'
  try {
    await tx.savepoint(async (sp) => {
      await execDdl(sp, 'CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS', [APP_DB_ROLE])
    })
  } catch (err) {
    if (pgCode(err) !== DUPLICATE_OBJECT) throw err
    action = 'updated'
  }

  let passwordSet = false
  if (action === 'created') {
    await execSecretDdl(tx, 'ALTER ROLE %I PASSWORD %L', [APP_DB_ROLE, verifier], 'ALTER ROLE PASSWORD')
    passwordSet = true
    progress.passwordSet = true
  } else {
    const current = await readRoleAttributes(tx)
    const clauses = attributeConvergenceClauses(current)
    await execDdl(tx, `ALTER ROLE %I WITH ${clauses.join(' ')}`, [APP_DB_ROLE])
    if (rotate) {
      await execSecretDdl(tx, 'ALTER ROLE %I PASSWORD %L', [APP_DB_ROLE, verifier], 'ALTER ROLE PASSWORD')
      passwordSet = true
      progress.passwordSet = true
    }
  }

  if (cap.setRoleTo) await tx.unsafe('RESET ROLE')

  const grants: string[] = [
    'GRANT USAGE ON SCHEMA public TO %I',
    'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I',
    'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I',
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I',
  ]
  for (const template of grants) {
    await execDdl(tx, template, [APP_DB_ROLE])
  }
  await execDdl(tx, 'REVOKE UPDATE, DELETE ON audit_event FROM %I', [APP_DB_ROLE])

  return { action, basis: cap.basis, setRoleTo: cap.setRoleTo, passwordSet }
}

async function commitProvisioning(
  sql: postgres.Sql<Record<string, unknown>>,
  input: ProvisionInput,
): Promise<ProvisionReport> {
  progress.txStarted = true
  try {
    return await sql.begin(async (tx) => provision(tx, input))
  } catch (err) {
    progress.txStarted = false
    throw err
  }
}

function reportProvisioning(report: ProvisionReport): void {
  const basis = report.setRoleTo ? `${report.basis} via ${report.setRoleTo}` : report.basis
  console.warn(
    `${TAG} role '${APP_DB_ROLE}' ${report.action} (basis: ${basis}); grants + default privileges applied; ` +
      `password ${
        report.passwordSet
          ? report.action === 'created'
            ? 'set (the role was created by this run)'
            : 'ROTATED (TOKENSCOPE_ROTATE_APP_DB_PASSWORD=true)'
          : 'untouched (this step never changes an existing role’s password unless TOKENSCOPE_ROTATE_APP_DB_PASSWORD=true)'
      }.`,
  )
}

async function verify(sql: Db, ownerUrl: string, password: string, report: ProvisionReport): Promise<void> {
  const { passwordSet } = report
  const [role] = await sql<{ canlogin: boolean; issuper: boolean; bypassrls: boolean; inherits: boolean }[]>`
    SELECT rolcanlogin AS canlogin, rolsuper AS issuper, rolbypassrls AS bypassrls, rolinherit AS inherits
      FROM pg_roles WHERE rolname = ${APP_DB_ROLE}
  `
  if (!role) throw new Error(`${TAG} verification failed: role '${APP_DB_ROLE}' does not exist after provisioning`)
  if (!role.canlogin) throw new Error(`${TAG} verification failed: role '${APP_DB_ROLE}' cannot LOGIN`)
  if (role.issuper) {
    throw new Error(
      `${TAG} verification failed: role '${APP_DB_ROLE}' is a SUPERUSER. A superuser bypasses RLS unconditionally — pointing the app at it would leave every policy inert while looking like enforcement.`,
    )
  }
  if (role.bypassrls) {
    throw new Error(
      `${TAG} verification failed: role '${APP_DB_ROLE}' has BYPASSRLS. That silences the whole estate exactly as SUPERUSER does, and it cannot be cleared from here unless this connection holds BYPASSRLS itself.`,
    )
  }
  if (role.inherits) {
    throw new Error(
      `${TAG} verification failed: role '${APP_DB_ROLE}' is INHERIT, not NOINHERIT. Postgres decides the RLS owner bypass with has_privs_of_role(), so an INHERITing member of a table owner bypasses RLS exactly as the owner does.`,
    )
  }

  await assertNoOwnerPrivileges(sql, 'verification failed')

  const posture = await sql<{ relname: string; enabled: boolean; forced: boolean }[]>`
    SELECT c.relname::text AS relname, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
     ORDER BY 1
  `
  const byName = new Map(posture.map((r) => [r.relname, r]))
  const missing = RLS_BOOTSTRAP_TABLE_NAMES.filter((t) => !byName.has(t))
  if (missing.length > 0) {
    throw new Error(`${TAG} verification failed: bootstrap table(s) not found: ${missing.join(', ')}`)
  }
  const bootstrapStillEnabled = RLS_BOOTSTRAP_TABLE_NAMES.filter((t) => byName.get(t)?.enabled)
  const bindingUnvetted = posture.filter((r) => r.enabled && !r.forced).map((r) => r.relname)
  if (bootstrapStillEnabled.length > 0 || bindingUnvetted.length > 0) {
    console.warn(
      `${TAG} RLS posture NOTE (reported, not enforced — this step never changes RLS state; the cutover sweep and then the rollout's phases own it): ` +
        `bootstrap table(s) ENABLED: ${bootstrapStillEnabled.join(', ') || 'none'}; ` +
        `ENABLED without FORCE: ${bindingUnvetted.join(', ') || 'none'}. ` +
        'A non-owner is bound by ENABLE alone, so anything listed here filters the app the moment it connects as the role. ' +
        'If the cutover has not run yet, that is what TOKENSCOPE_RLS_CUTOVER_SWEEP=true (Bicep: runRlsCutoverSweep) is for.',
    )
  }

  const configured = process.env.TOKENSCOPE_APP_DATABASE_URL?.trim()
  const source = configured ? 'TOKENSCOPE_APP_DATABASE_URL' : 'derived from DATABASE_URL'
  const advisoryOnly = !configured && !passwordSet
  const probeUrl = configured || deriveAppUrl(ownerUrl, APP_DB_ROLE, password)
  const probe = createDbClient(probeUrl, {
    max: 1,
    idle_timeout: 5,
    connect_timeout: CONNECT_TIMEOUT_S,
    connection: { statement_timeout: PROBE_STATEMENT_TIMEOUT },
  })
  let who: { me: string } | undefined
  let probeErr: unknown
  try {
    ;[who] = await probe<{ me: string }[]>`SELECT current_user::text AS me`
  } catch (err) {
    probeErr = err
  } finally {
    await probe.end({ timeout: 5 }).catch(() => undefined)
  }

  if (probeErr) {
    const code = pgCode(probeErr)
    const detail = `could not connect as '${APP_DB_ROLE}' using the app URL (${source})${code ? ` [SQLSTATE ${code}]` : ''}`
    if (advisoryOnly) {
      console.warn(
        `${TAG} NOTE (not a failure): ${detail}. Nothing connects as this role yet — TOKENSCOPE_APP_DATABASE_URL is unset — and this run did not set the role's password, so this only says the role does not hold TOKENSCOPE_APP_DB_PASSWORD. ` +
          'If they are meant to agree, roll the credential deliberately: re-apply infra.yml with writeAppDbPassword=true, then one boot with TOKENSCOPE_ROTATE_APP_DB_PASSWORD=true.',
      )
    } else {
      throw new Error(`${TAG} verification failed: ${detail}.`, { cause: probeErr })
    }
  } else if (who?.me !== APP_DB_ROLE) {
    const detail = `the app URL (${source}) authenticated as '${who?.me ?? 'unknown'}', not '${APP_DB_ROLE}'`
    if (advisoryOnly) console.warn(`${TAG} NOTE (not a failure): ${detail}.`)
    else throw new Error(`${TAG} verification failed: ${detail}`)
  }

  console.warn(
    `${TAG} verified: role exists, can log in, is not SUPERUSER / BYPASSRLS / INHERIT, and cannot reach a table owner.${
      probeErr || who?.me !== APP_DB_ROLE ? '' : ` The app URL (${source}) authenticates as it.`
    }`,
  )
}

const RECOVERY_TAKE_RUNTIME_OFF_THE_ROLE =
  `RECOVERY (no database access needed): set \`param useAppRoleAtRuntime = false\` in infra/parameters/dev.bicepparam and dispatch infra.yml. ` +
  `That returns the runtime pools to the OWNER connection immediately and the app boots — the policies were inert on that connection anyway. Then fix the cause:`

const FIX_THE_CREDENTIAL =
  `the two that actually happen are: provisionAppRole is on without hasAppRoleSecrets, so TOKENSCOPE_APP_DB_PASSWORD never reached the container; ` +
  `or the role's password and the app-db-password secret have drifted apart. This step does not change an existing role's password unless TOKENSCOPE_ROTATE_APP_DB_PASSWORD is set, so roll it deliberately: re-apply with writeAppDbPassword=true, then ONE boot with rotateAppDbPassword=true.`

type RuntimeCredential =
  | { state: 'absent' }
  | { state: 'ok' }
  | { state: 'wrong-role'; detail: string }
  | { state: 'auth-failed'; detail: string }
  | { state: 'no-database'; detail: string }
  | { state: 'server-error'; detail: string }
  | { state: 'unreachable'; detail: string }
  | { state: 'malformed'; detail: string }

async function classifyRuntimeCredential(): Promise<RuntimeCredential> {
  const configured = process.env.TOKENSCOPE_APP_DATABASE_URL?.trim()
  if (!configured) return { state: 'absent' }

  const malformed = malformedConnectionUrl(configured)
  if (malformed) return { state: 'malformed', detail: malformed }

  let probe: ReturnType<typeof createDbClient>
  try {
    probe = createDbClient(configured, {
      max: 1,
      idle_timeout: 5,
      connect_timeout: CONNECT_TIMEOUT_S,
      connection: { statement_timeout: PROBE_STATEMENT_TIMEOUT },
    })
  } catch (err) {
    return { state: 'malformed', detail: err instanceof Error ? err.message : String(err) }
  }

  try {
    const [who] = await probe<{ me: string }[]>`SELECT current_user::text AS me`
    if (who?.me === APP_DB_ROLE) return { state: 'ok' }
    return { state: 'wrong-role', detail: `it authenticates as '${who?.me ?? 'unknown'}', not '${APP_DB_ROLE}'` }
  } catch (err) {
    const code = pgCode(err)
    const detail = `${err instanceof Error ? err.message : String(err)}${code ? ` [${code}]` : ''}`
    if (!serverAnswered(err)) return { state: 'unreachable', detail }
    if (isAuthFailure(code)) return { state: 'auth-failed', detail }
    if (code === MISSING_DATABASE) return { state: 'no-database', detail }
    return { state: 'server-error', detail }
  } finally {
    await probe.end({ timeout: 5 }).catch(() => undefined)
  }
}

const progress = { txStarted: false, committed: false, passwordSet: false }

function progressLine(): string {
  if (progress.committed) {
    return (
      `the transaction COMMITTED before this failure: the role's attributes and its grants are in place. ` +
      (progress.passwordSet
        ? `The role's password WAS set by this run, so '${APP_DB_ROLE}' now holds TOKENSCOPE_APP_DB_PASSWORD.`
        : "The role's password was NOT touched — this step only sets it when it CREATEs the role, or when TOKENSCOPE_ROTATE_APP_DB_PASSWORD=true.")
    )
  }
  if (progress.txStarted) {
    return (
      `the transaction was IN FLIGHT and its OUTCOME IS UNKNOWN — it had not returned, so it may or may not have committed. ` +
      (progress.passwordSet
        ? `If it committed, '${APP_DB_ROLE}' now holds TOKENSCOPE_APP_DB_PASSWORD; if it rolled back, the role's previous password stands. Both are credentials some deployment holds.`
        : "It carried no password statement, so the role's password is what it was either way.")
    )
  }
  return `nothing was committed — every write is in one transaction and it had not started. The role and its grants are exactly as they were before this run.`
}

function abortReason(cred: RuntimeCredential): { why: string; recovery: string } | null {
  switch (cred.state) {
    case 'malformed':
      return {
        why:
          `TOKENSCOPE_APP_DATABASE_URL is not a usable connection URL (${cred.detail}). ` +
          'The runtime pools parse it with the same driver, so every one of them would fail to start.',
        recovery: `${RECOVERY_TAKE_RUNTIME_OFF_THE_ROLE} the database-url-app Key Vault secret is not a connection URL at all — re-apply infra.yml with writeAppDbPassword=true, which is what builds it.`,
      }
    case 'auth-failed':
      return {
        why:
          `the server REFUSED the credential in TOKENSCOPE_APP_DATABASE_URL (${cred.detail}) — SQLSTATE class 28, which is the server saying it considered the identity and rejected it. ` +
          'The runtime pools are configured to connect as a role this credential does not open, so booting would serve 500s from a deploy that reported healthy.',
        recovery: `${RECOVERY_TAKE_RUNTIME_OFF_THE_ROLE} ${FIX_THE_CREDENTIAL}`,
      }
    case 'no-database':
      return {
        why:
          `TOKENSCOPE_APP_DATABASE_URL names a database that does not exist (${cred.detail}). ` +
          'That is not an authentication failure and no credential change can repair it, but every runtime pool fails for as long as that URL is in use.',
        recovery: `${RECOVERY_TAKE_RUNTIME_OFF_THE_ROLE} the DATABASE NAME in the database-url-app secret is wrong — rebuild it with an infra.yml apply (writeAppDbPassword=true) and compare it with the database-url secret. Do NOT roll the role's password: 3D000 is not about the credential.`,
      }
    case 'wrong-role':
      return {
        why:
          `TOKENSCOPE_APP_DATABASE_URL does not authenticate as the app role (${cred.detail}). ` +
          'The runtime would connect as something other than the non-owner role, so the policies would not execute as the cutover claims.',
        recovery: `${RECOVERY_TAKE_RUNTIME_OFF_THE_ROLE} ${FIX_THE_CREDENTIAL}`,
      }
    case 'unreachable':
    case 'server-error':
    case 'ok':
    case 'absent':
      return null
  }
}

function describeCredential(cred: RuntimeCredential): string {
  switch (cred.state) {
    case 'ok':
      return `it authenticates as '${APP_DB_ROLE}'.`
    case 'absent':
      return 'TOKENSCOPE_APP_DATABASE_URL is not set, so there was nothing to probe.'
    case 'unreachable':
      return (
        `it could NOT BE TESTED: nothing answered at that host (${cred.detail}). The server never replied, so this is not evidence the credential is wrong and boot is not aborted on it. ` +
        'Look at DNS, the private endpoint, the firewall, TLS, whether the server is up — and at whether that URL names the host you meant. ' +
        'If the fault persists the revision fails its readiness probe and Container Apps keeps the previous revision, so continuing costs nothing; if it was a blip, the app serves.'
      )
    case 'server-error':
      return (
        `the server answered, but not about identity (${cred.detail}). A SQLSTATE outside class 28 says nothing about whether the credential is right — '53300 too many connections for role' is the one that really happens — and it is usually transient, so boot is not aborted on it. ` +
        'If it persists the revision fails its readiness probe and Container Apps keeps the previous revision.'
      )
    case 'malformed':
    case 'auth-failed':
    case 'no-database':
    case 'wrong-role':
      return `it is BROKEN (${cred.detail}).`
  }
}

async function dormantCredentialCheck(): Promise<void> {
  if (!process.env.TOKENSCOPE_APP_DATABASE_URL?.trim()) {
    console.warn(
      `${TAG} dormant — set TOKENSCOPE_PROVISION_APP_ROLE=true (with TOKENSCOPE_APP_DB_PASSWORD) to provision the '${APP_DB_ROLE}' role. Nothing was read or written.`,
    )
    return
  }
  const cred = await classifyRuntimeCredential()
  const abort = abortReason(cred)
  if (abort) {
    console.error(
      `${TAG} dormant (TOKENSCOPE_PROVISION_APP_ROLE is not 'true'), BUT the runtime is pointed at the app role and ${abort.why} Nothing was written — this path only probes. Aborting instead of booting into 503s.\n${abort.recovery}`,
    )
    process.exit(EXIT_UNSAFE_TO_BOOT)
  }
  console.warn(
    `${TAG} dormant — provisioning was not requested. Nothing was written. The runtime IS pointed at '${APP_DB_ROLE}' (TOKENSCOPE_APP_DATABASE_URL is set), so that credential was probed: ${describeCredential(
      cred,
    )}`,
  )
}

async function main(): Promise<void> {
  const optedIn = process.env.TOKENSCOPE_PROVISION_APP_ROLE === 'true'
  const password = process.env.TOKENSCOPE_APP_DB_PASSWORD ?? ''
  const rotate = process.env.TOKENSCOPE_ROTATE_APP_DB_PASSWORD === 'true'

  if (!optedIn) {
    await dormantCredentialCheck()
    return
  }

  if (password.trim() === '') {
    throw new Error(
      `${TAG} TOKENSCOPE_PROVISION_APP_ROLE=true but TOKENSCOPE_APP_DB_PASSWORD is ${
        process.env.TOKENSCOPE_APP_DB_PASSWORD === undefined ? 'not set' : 'empty'
      }. Provisioning was REQUESTED and cannot proceed: the '${APP_DB_ROLE}' role needs a password. ` +
        'Set the app-db-password Key Vault secret (infra.yml with writeAppDbPassword=true) or unset the flag.',
    )
  }

  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error(
      `${TAG} TOKENSCOPE_PROVISION_APP_ROLE=true but DATABASE_URL is not set — nothing to provision against`,
    )
  }

  assertSafeIdentifier(APP_DB_ROLE, 'app role')
  for (const table of RLS_BOOTSTRAP_TABLE_NAMES) assertSafeIdentifier(table, 'bootstrap table')

  if (rotate) {
    console.warn(
      `${TAG} TOKENSCOPE_ROTATE_APP_DB_PASSWORD=true — an EXISTING role's password will be set to TOKENSCOPE_APP_DB_PASSWORD. ` +
        'This is the only path that does that. Turn it back off after this boot: left on, every restart is a rotation, and a restart that rotates can take the credential out from under a replica that is already serving.',
    )
  }

  let deadline: NodeJS.Timeout | undefined
  const budget = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => {
      reject(
        new Error(
          `${TAG} BUDGET EXCEEDED: provisioning did not finish within ${
            PROVISION_BUDGET_MS / 1000
          }s and was stopped so it could exit with a code entrypoint.sh understands, rather than being SIGKILLed by the platform's start probe.`,
        ),
      )
    }, PROVISION_BUDGET_MS)
  })
  try {
    await Promise.race([provisionRun(url, password, rotate), budget])
  } finally {
    if (deadline) clearTimeout(deadline)
  }
}

async function provisionRun(url: string, password: string, rotate: boolean): Promise<void> {
  const sql = createDbClient(url, {
    max: 2,
    idle_timeout: 5,
    connect_timeout: CONNECT_TIMEOUT_S,
    connection: { statement_timeout: POOL_STATEMENT_TIMEOUT },
  })
  let lock: Awaited<ReturnType<typeof sql.reserve>> | undefined
  try {
    lock = await sql.reserve()
    await lock.unsafe(`SET lock_timeout = '${LOCK_WAIT}'`)
    await lock.unsafe(`SET statement_timeout = '${LOCK_WAIT_STATEMENT_TIMEOUT}'`)
    try {
      await lock`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`
    } catch (err) {
      throw new Error(
        `${TAG} another replica holds the provisioning lock and did not release it within ${LOCK_WAIT}${
          pgCode(err) ? ` [SQLSTATE ${pgCode(err)}]` : ''
        }. Nothing was read or written; the next boot retries.`,
        { cause: err },
      )
    }
    await lock.unsafe(`SET statement_timeout = '${POOL_STATEMENT_TIMEOUT}'`)

    const cap = await resolveProvisionBasis(sql)
    await assertNoOwnerPrivileges(sql, 'refusing to provision')
    const verifier = scramSha256Verifier(password)
    const report = await commitProvisioning(sql, { verifier, cap, rotate })
    try {
      progress.committed = true
      progress.txStarted = false
      progress.passwordSet = report.passwordSet
      reportProvisioning(report)
      await verify(sql, url, password, report)
    } catch (err) {
      throw new Error(`${TAG} the run COMMITTED and then failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      })
    }
  } finally {
    if (lock) {
      await lock`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      lock.release()
    }
    await sql.end({ timeout: 5 })
  }
}

main().catch(async (err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))

  console.error(`${TAG} ${progressLine()}`)

  const cred = await classifyRuntimeCredential()
  const abort = abortReason(cred)
  if (abort) {
    console.error(`${TAG} AND ${abort.why} Aborting instead.\n${abort.recovery}`)
    process.exit(EXIT_UNSAFE_TO_BOOT)
  }
  if (cred.state === 'ok') {
    console.error(
      `${TAG} TOKENSCOPE_APP_DATABASE_URL still authenticates as '${APP_DB_ROLE}', so the runtime is not stranded. Boot continues; the next boot retries.`,
    )
  } else if (cred.state !== 'absent') {
    console.error(`${TAG} the runtime credential: ${describeCredential(cred)} Boot continues; the next boot retries.`)
  }
  process.exit(1)
})
