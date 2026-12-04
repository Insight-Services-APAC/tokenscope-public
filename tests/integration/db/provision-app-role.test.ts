import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import type { Readable } from 'node:stream'
import { sql } from 'drizzle-orm'
import postgres from 'postgres'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  RLS_APP_ROLE as APP_DB_ROLE,
  RLS_BOOTSTRAP_TABLE_NAMES,
  RLS_PROVISION_LOCK_CLASS,
  RLS_PROVISION_LOCK_KEY,
} from '../../../scripts/rls-roles'

const REPO_ROOT = resolve(__dirname, '../../..')

const ON_SHARED_CLUSTER = Boolean(process.env.TEST_PG_URL)

function resolveTsx(): string {
  for (let dir = REPO_ROOT; ; dir = dirname(dir)) {
    const candidate = resolve(dir, 'node_modules/.bin/tsx')
    if (existsSync(candidate)) return candidate
    if (dirname(dir) === dir) throw new Error('tsx not found — entrypoint.sh runs the script with it')
  }
}
const TSX_BIN = resolveTsx()

const PW_FIRST = "9a1e-p@ss'w\\ord-one"
const PW_ROTATED = '9a1e-second#pw/two'
const PW_LOGGED = '9a1e-cleartext-canary-7f3d'
const PW_SETROLE = '9a1e-set-role#pw'

const TEAMMATE_ID = '9a1e0000-0000-4000-8000-000000000101'
const OWNER_GRANT_ID = '9a1e0000-0000-4000-8000-000000000102'

const sfx = randomUUID().replace(/-/g, '').slice(0, 10)
const SETROLE_ADMIN = `prov_admin_${sfx}`
const SETROLE_OWNER = `prov_owner_${sfx}`
const PLAIN_CREATEROLE = `prov_plain_${sfx}`
const FIXTURE_PW = 'fixture-pw'

let t: TestDb
let postureBefore: Map<string, boolean>
let tableOwner = ''
let accessHash = ''

interface RunResult {
  code: number
  out: string
}

function runProvision(env: Record<string, string>): Promise<RunResult> {
  return new Promise<RunResult>((done) => {
    execFile(
      process.execPath,
      [TSX_BIN, 'drizzle/provision-app-role.ts'],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
        timeout: 120_000,
      },
      (err, stdout, stderr) => {
        const raw = err ? (err as { code?: number | string }).code : 0
        done({ code: typeof raw === 'number' ? raw : err ? 1 : 0, out: `${stdout}${stderr}` })
      },
    )
  })
}

async function rlsPosture(): Promise<Map<string, boolean>> {
  const rows = await t.client<{ relname: string; enabled: boolean }[]>`
    SELECT c.relname, c.relrowsecurity AS enabled
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  `
  return new Map(rows.map((r) => [r.relname, r.enabled]))
}

interface AppRoleRow {
  canlogin: boolean
  issuper: boolean
  bypassrls: boolean
  inherits: boolean
}

async function appRoleRow(): Promise<AppRoleRow | undefined> {
  const [row] = await t.client<AppRoleRow[]>`
    SELECT rolcanlogin AS canlogin, rolsuper AS issuper,
           rolbypassrls AS bypassrls, rolinherit AS inherits
      FROM pg_roles WHERE rolname = ${APP_DB_ROLE}
  `
  return row
}

function appUrl(password: string): string {
  const u = new URL(t.url)
  u.username = encodeURIComponent(APP_DB_ROLE)
  u.password = encodeURIComponent(password)
  return u.toString()
}

function roleUrl(role: string, password: string): string {
  const u = new URL(t.url)
  u.username = encodeURIComponent(role)
  u.password = encodeURIComponent(password)
  return u.toString()
}

function appClient(password: string): postgres.Sql {
  return postgres(appUrl(password), { max: 1, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
}

beforeAll(async () => {
  t = await startTestDb()

  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'pr-app-role', displayName: 'Provision' })
    .returning()
  const [unit] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId: region!.id,
      path: 'prappRole',
      code: 'default',
      displayName: 'Provision (default)',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  await t.db.insert(schema.teammate).values({
    id: TEAMMATE_ID,
    entraOid: 'oid-provision-app-role',
    email: 'provision@x.test',
    displayName: 'Provision Dev',
    regionId: region!.id,
    orgUnitId: unit!.id,
    role: 'developer',
  })
  await t.db.insert(schema.couOwner).values({
    id: OWNER_GRANT_ID,
    orgUnitId: unit!.id,
    teammateId: TEAMMATE_ID,
  })

  const [client] = await t.db
    .insert(schema.oauthClient)
    .values({
      clientSecretHash: 'csh-provision',
      clientName: 'provision',
      redirectUris: ['http://127.0.0.1:7777/callback'],
    })
    .returning()
  accessHash = 'provision-access-hash'
  const now = Date.now()
  await t.db.insert(schema.oauthToken).values({
    accessTokenHash: accessHash,
    refreshTokenHash: 'provision-refresh-hash',
    clientId: client!.clientId,
    teammateId: TEAMMATE_ID,
    scope: 'tokenscope.emit',
    accessIssuedAt: new Date(now),
    accessExpiresAt: new Date(now + 3_600_000),
    refreshIssuedAt: new Date(now),
    refreshExpiresAt: new Date(now + 86_400_000),
  })

  postureBefore = await rlsPosture()
  const [owner] = await t.client<{ owner: string }[]>`
    SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'teammate'
  `
  tableOwner = owner!.owner
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe.skipIf(ON_SHARED_CLUSTER)('dormant only when nobody asked — all four combinations', () => {
  it('the migrations left every bootstrap table RLS-ENABLED (otherwise the cases below prove nothing)', () => {
    for (const table of RLS_BOOTSTRAP_TABLE_NAMES) {
      expect(postureBefore.get(table), `${table} should start RLS-enabled`).toBe(true)
    }
  })

  const dormantCases: Array<[string, Record<string, string>]> = [
    ['neither variable', {}],
    ['the password alone', { TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST }],
    [
      'the flag set to something other than true',
      { TOKENSCOPE_PROVISION_APP_ROLE: '1', TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST },
    ],
  ]

  it.each(dormantCases)('with %s it exits 0, says so, and touches nothing', async (_label, env) => {
    const r = await runProvision({ DATABASE_URL: t.url, ...env })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('dormant')
    expect(await appRoleRow()).toBeUndefined()
    expect(await rlsPosture()).toEqual(postureBefore)
  })

  const loudCases: Array<[string, Record<string, string>]> = [
    ['the flag alone (password not set)', { TOKENSCOPE_PROVISION_APP_ROLE: 'true' }],
    ['the flag with an EMPTY password', { TOKENSCOPE_PROVISION_APP_ROLE: 'true', TOKENSCOPE_APP_DB_PASSWORD: '' }],
    [
      'the flag with a whitespace-only password',
      { TOKENSCOPE_PROVISION_APP_ROLE: 'true', TOKENSCOPE_APP_DB_PASSWORD: '   ' },
    ],
  ]

  it.each(loudCases)('with %s it FAILS loudly and names the cause', async (_label, env) => {
    const r = await runProvision({ DATABASE_URL: t.url, ...env })
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toContain('TOKENSCOPE_APP_DB_PASSWORD')
    expect(r.out).not.toContain('dormant')
    expect(await appRoleRow(), 'a refusal must not half-provision').toBeUndefined()
    expect(await rlsPosture()).toEqual(postureBefore)
  })

  it('opted in with no DATABASE_URL it fails loudly instead of pretending', async () => {
    const r = await runProvision({
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST,
    })
    expect(r.code).toBe(1)
    expect(r.out).toContain('DATABASE_URL')
    expect(await appRoleRow()).toBeUndefined()
  })
})

let createRunOut = ''

describe.skipIf(ON_SHARED_CLUSTER)('opted in: it creates the role, and changes nothing else', () => {
  it('creates a NON-SUPERUSER login role and reports what it did', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST,
    })
    createRunOut = r.out
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`role '${APP_DB_ROLE}' created`)
    expect(r.out).toContain('verified')

    const role = await appRoleRow()
    expect(role?.canlogin).toBe(true)
    expect(role?.issuper).toBe(false)
    expect(role?.bypassrls).toBe(false)
    expect(role?.inherits).toBe(false)
  })

  it('leaves EVERY table’s RLS posture exactly as it found it — the create path', async () => {
    expect(await rlsPosture(), 'creating a role is not a cutover').toEqual(postureBefore)
    const enabled = [...postureBefore].filter(([, on]) => on).map(([name]) => name)
    expect(enabled.length, 'a database with no RLS-enabled tables would pass this vacuously').toBeGreaterThan(5)
    expect(enabled).toContain('inbox_item')
    for (const table of RLS_BOOTSTRAP_TABLE_NAMES) expect(enabled).toContain(table)
  })

  it('…and the update path leaves it alone too, ledger or no ledger', async () => {
    await t.client`
      INSERT INTO seed_state (name, version, applied_at) VALUES ('rls-app-role', 0, now())
      ON CONFLICT (name) DO UPDATE SET version = 0
    `
    const before = await rlsPosture()
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST,
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`role '${APP_DB_ROLE}' updated`)
    expect(await rlsPosture()).toEqual(before)
    await t.client`DELETE FROM seed_state WHERE name = 'rls-app-role'`
  })

  it('reports the posture it found, as a note, and still exits 0', () => {
    expect(createRunOut).toContain('RLS posture NOTE (reported, not enforced')
    expect(createRunOut, 'the bootstrap tables are still enabled here, and that is worth saying').toContain(
      'oauth_token',
    )
    expect(createRunOut, 'and it names the flag that would fix it').toContain('TOKENSCOPE_RLS_CUTOVER_SWEEP')
    expect(createRunOut).toContain('verified')
  })

  it('says the password was SET because the role was created, not "rotated"', () => {
    expect(createRunOut).toContain('password set (the role was created by this run)')
  })

  it('never prints the password', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST,
    })
    expect(r.out).not.toContain(PW_FIRST)
    expect(r.out).not.toContain(encodeURIComponent(PW_FIRST))
  })
})


describe.skipIf(ON_SHARED_CLUSTER)('the role it creates actually works', () => {
  const NEEDS_RLS_OFF = ['oauth_token', 'teammate', 'org_unit', 'audit_event', 'cou_owner']
  beforeAll(async () => {
    for (const table of NEEDS_RLS_OFF) {
      await t.client.unsafe(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`)
    }
  })
  afterAll(async () => {
    for (const table of NEEDS_RLS_OFF) {
      await t.client.unsafe(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`).catch(() => undefined)
    }
  })

  it('is a genuine non-owner: it can log in, and it does NOT own the tables', async () => {
    const app = appClient(PW_FIRST)
    try {
      const [who] = await app<{ me: string; owner: string; su: boolean }[]>`
        SELECT current_user::text AS me,
               (SELECT tableowner FROM pg_tables WHERE tablename = 'oauth_token') AS owner,
               (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su
      `
      expect(who!.me).toBe(APP_DB_ROLE)
      expect(who!.owner).not.toBe(APP_DB_ROLE)
      expect(who!.su).toBe(false)
    } finally {
      await app.end({ timeout: 5 })
    }
  })

  it('runs the pre-identity paths with no RLS context (once the sweep has run)', async () => {
    const app = appClient(PW_FIRST)
    try {
      const bearer = await app<{ teammate_id: string; org_path: string }[]>`
        SELECT tok.teammate_id::text AS teammate_id, ou.path::text AS org_path
          FROM oauth_token tok
          JOIN teammate tm ON tm.id = tok.teammate_id
          JOIN org_unit ou ON ou.id = tm.org_unit_id
         WHERE tok.access_token_hash = ${accessHash}
         LIMIT 1
      `
      expect(bearer).toHaveLength(1)
      expect(bearer[0]!.teammate_id).toBe(TEAMMATE_ID)

      await expect(
        app`INSERT INTO audit_event (event_type, payload) VALUES ('provision-probe', '{}'::jsonb)`,
      ).resolves.toBeDefined()
    } finally {
      await app.end({ timeout: 5 })
    }
  })

  it('can append to audit_event but neither update nor delete it', async () => {
    const [priv] = await t.client<{ ins: boolean; upd: boolean; del: boolean }[]>`
      SELECT has_table_privilege(${APP_DB_ROLE}, 'audit_event', 'INSERT') AS ins,
             has_table_privilege(${APP_DB_ROLE}, 'audit_event', 'UPDATE') AS upd,
             has_table_privilege(${APP_DB_ROLE}, 'audit_event', 'DELETE') AS del`
    expect(priv).toEqual({ ins: true, upd: false, del: false })
  })

  it('CAN insert, update and delete provider_usage_fact — the provider-transform worker runs as this role', async () => {
    const app = appClient(PW_FIRST)
    try {
      const [inserted] = await app<{ id: string }[]>`
        INSERT INTO provider_usage_fact (source, provider, date, tool, model, cost_type, cost_usd, actor_ref)
        VALUES ('prov-app-role-test', 'anthropic', DATE '2026-08-01', 'claude_code', 'sonnet', 'tokens', 1.25, 'provision@x.test')
        RETURNING id::text AS id
      `
      expect(inserted?.id).toBeTruthy()
      const updated = await app`
        UPDATE provider_usage_fact SET cost_usd = 2.50 WHERE id = ${inserted!.id}::uuid RETURNING id
      `
      expect(updated).toHaveLength(1)
      const deleted = await app`
        DELETE FROM provider_usage_fact WHERE id = ${inserted!.id}::uuid RETURNING id
      `
      expect(deleted).toHaveLength(1)
    } finally {
      await app.end({ timeout: 5 })
    }
  })

  it('IS bound by RLS when a table has it enabled — the point of the whole exercise', async () => {
    await t.client.unsafe(`ALTER TABLE cou_owner ENABLE ROW LEVEL SECURITY`)
    const app = appClient(PW_FIRST)
    try {
      const asApp = await app`SELECT id FROM cou_owner WHERE id = ${OWNER_GRANT_ID}::uuid`
      const asOwner = await t.client`SELECT id FROM cou_owner WHERE id = ${OWNER_GRANT_ID}::uuid`
      expect(asOwner).toHaveLength(1)
      expect(asApp).toHaveLength(0)
    } finally {
      await app.end({ timeout: 5 })
      await t.client.unsafe(`ALTER TABLE cou_owner DISABLE ROW LEVEL SECURITY`)
    }
  })

  it('reaches tables created AFTER it was granted (the ALTER DEFAULT PRIVILEGES half)', async () => {
    await t.client.unsafe(`
      CREATE TABLE later_migration_table (id bigserial PRIMARY KEY, note text NOT NULL)
    `)
    const app = appClient(PW_FIRST)
    try {
      await expect(app`INSERT INTO later_migration_table (note) VALUES ('written by the app role')`).resolves.toBeDefined()
      const rows = await app<{ note: string }[]>`SELECT note FROM later_migration_table`
      expect(rows).toHaveLength(1)
    } finally {
      await app.end({ timeout: 5 })
      await t.client.unsafe('DROP TABLE later_migration_table')
    }
  })
})

describe.skipIf(ON_SHARED_CLUSTER)('the cleartext password never reaches the server', () => {
  const canReadLogs = () => Boolean(t.container)

  afterAll(async () => {
    await t.client.unsafe(`ALTER SYSTEM RESET log_statement`).catch(() => undefined)
    await t.client.unsafe(`SELECT pg_reload_conf()`).catch(() => undefined)
  })

  it('sends a SCRAM verifier, not the password — read off the server log', async () => {
    if (!canReadLogs()) {
      expect(true).toBe(true)
      return
    }
    await t.client.unsafe(`ALTER SYSTEM SET log_statement = 'all'`)
    await t.client.unsafe(`SELECT pg_reload_conf()`)
    const since = Math.floor(Date.now() / 1000) - 1

    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_LOGGED,
      TOKENSCOPE_ROTATE_APP_DB_PASSWORD: 'true',
    })
    expect(r.code, r.out).toBe(0)

    const logs = await collectLogs(await t.container!.logs({ since }), 3_000)
    expect(logs, 'log capture caught nothing — the assertion below would be vacuous').toContain('ALTER ROLE')
    expect(logs, 'the derived verifier is what rides the statement').toContain('SCRAM-SHA-256$4096:')
    expect(logs, 'the CLEARTEXT password must never reach the server').not.toContain(PW_LOGGED)

    const app = appClient(PW_LOGGED)
    try {
      const [who] = await app<{ me: string }[]>`SELECT current_user::text AS me`
      expect(who!.me).toBe(APP_DB_ROLE)
    } finally {
      await app.end({ timeout: 5 })
    }

    await t.client.unsafe(`ALTER SYSTEM RESET log_statement`)
    await t.client.unsafe(`SELECT pg_reload_conf()`)
  }, 60_000)
})

function collectLogs(stream: Readable, ms: number): Promise<string> {
  return new Promise((done) => {
    let buf = ''
    const finish = (): void => {
      clearTimeout(timer)
      stream.destroy()
      done(buf)
    }
    const timer = setTimeout(finish, ms)
    stream.on('data', (chunk: Buffer | string) => {
      buf += chunk.toString()
    })
    stream.on('end', finish)
    stream.on('error', finish)
  })
}

describe.skipIf(ON_SHARED_CLUSTER)('the password is set once, and a later boot never moves it', () => {
  beforeAll(async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST,
      TOKENSCOPE_ROTATE_APP_DB_PASSWORD: 'true',
    })
    expect(r.code, r.out).toBe(0)
  }, 60_000)

  it('a second run is a clean no-op-shaped success that reports the role as updated', async () => {
    const before = await rlsPosture()
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_FIRST,
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`role '${APP_DB_ROLE}' updated`)
    expect(await rlsPosture()).toEqual(before)

    const app = appClient(PW_FIRST)
    try {
      await expect(app`SELECT 1 AS ok`).resolves.toBeDefined()
    } finally {
      await app.end({ timeout: 5 })
    }
  })

  it('a run carrying a DIFFERENT password does NOT move it — the live credential survives', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('password untouched')
    expect(r.out, 'and it names the flag that WOULD roll it').toContain('TOKENSCOPE_ROTATE_APP_DB_PASSWORD')

    const live = appClient(PW_FIRST)
    try {
      const [who] = await live<{ me: string }[]>`SELECT current_user::text AS me`
      expect(who!.me).toBe(APP_DB_ROLE)
    } finally {
      await live.end({ timeout: 5 })
    }
    const notApplied = appClient(PW_ROTATED)
    try {
      await expect(notApplied`SELECT 1 AS ok`).rejects.toThrow()
    } finally {
      await notApplied.end({ timeout: 5 }).catch(() => undefined)
    }
  })

  it('reports the drift instead of failing verification on it', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('NOTE (not a failure)')
    expect(r.out).toContain('verified')
  })

  it('rotates it only when TOKENSCOPE_ROTATE_APP_DB_PASSWORD=true — the old one stops working, the new one starts', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
      TOKENSCOPE_ROTATE_APP_DB_PASSWORD: 'true',
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('password ROTATED')
    expect(r.out, 'it must tell the operator to turn it back off').toContain('Turn it back off after this boot')

    const fresh = appClient(PW_ROTATED)
    try {
      const [who] = await fresh<{ me: string }[]>`SELECT current_user::text AS me`
      expect(who!.me).toBe(APP_DB_ROLE)
    } finally {
      await fresh.end({ timeout: 5 })
    }

    const stale = appClient(PW_FIRST)
    try {
      await expect(stale`SELECT 1 AS ok`).rejects.toThrow()
    } finally {
      await stale.end({ timeout: 5 }).catch(() => undefined)
    }
  })

  it('refuses to run as the app role itself — migrations must own their objects', async () => {
    const r = await runProvision({
      DATABASE_URL: appUrl(PW_ROTATED),
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
    })
    expect(r.code).toBe(1)
    expect(r.out).toContain('must stay the OWNER')
  })
})

describe.skipIf(ON_SHARED_CLUSTER)('exit 3 is about the RUNTIME credential, and only when it is really broken', () => {
  it('a credential the SERVER REFUSES is exit 3, and names the recovery', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DATABASE_URL: appUrl('9a1e-not-the-password'),
    })
    expect(r.code, r.out).toBe(3)
    expect(r.out).toContain('TOKENSCOPE_APP_DB_PASSWORD')
    expect(r.out, 'the server answered — this is authentication, not connectivity').toContain(
      'the server REFUSED the credential',
    )
    expect(r.out).toContain('28P01')
    expect(r.out, 'and it says WHY that is the auth answer').toContain('SQLSTATE class 28')
    expect(r.out).toContain('useAppRoleAtRuntime = false')
    expect(r.out).toContain('infra/parameters/dev.bicepparam')
  })

  it('a 53300 (too many connections) is exit 1, NOT a credential problem', async () => {
    await t.client.unsafe(`ALTER ROLE ${APP_DB_ROLE} CONNECTION LIMIT 0`)
    try {
      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DATABASE_URL: appUrl(PW_ROTATED),
      })
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('53300')
      expect(r.out, 'it must say the answer was not about identity').toContain('not about identity')
      expect(r.out, 'rotating a password cannot clear a connection limit').not.toContain('useAppRoleAtRuntime = false')
      expect(r.out).not.toContain('the server REFUSED the credential')
    } finally {
      await t.client.unsafe(`ALTER ROLE ${APP_DB_ROLE} CONNECTION LIMIT -1`)
    }
  })

  it('a 3D000 (no such database) is exit 3, and the recovery does NOT say "rotate"', async () => {
    const wrongDb = new URL(appUrl(PW_ROTATED))
    wrongDb.pathname = '/no_such_database_9a1e'
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DATABASE_URL: wrongDb.toString(),
    })
    expect(r.code, r.out).toBe(3)
    expect(r.out).toContain('3D000')
    expect(r.out).toContain('names a database that does not exist')
    expect(r.out, 'the lever is still the lever').toContain('useAppRoleAtRuntime = false')
    expect(r.out, 'but the cause is the database NAME').toContain('DATABASE NAME')
    expect(r.out, 'and it must say so explicitly, because the old text did the opposite').toContain(
      "Do NOT roll the role's password",
    )
  })

  it('a MALFORMED runtime URL is exit 3 too', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DATABASE_URL: 'not-a-url',
    })
    expect(r.code, r.out).toBe(3)
    expect(r.out).toContain('not a usable connection URL')
    expect(r.out).toContain('useAppRoleAtRuntime = false')
  })

  it('an UNREACHABLE database is exit 1, not 3 — and the message says why that is safe', async () => {
    const dead = new URL(t.url)
    dead.port = '1'
    dead.username = encodeURIComponent(APP_DB_ROLE)
    dead.password = encodeURIComponent(PW_ROTATED)

    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DATABASE_URL: dead.toString(),
    })
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain('could NOT BE TESTED')
    expect(r.out, 'and it points at the network, not at the credential').toContain('private endpoint')
    expect(r.out, 'the recovery for a credential is the WRONG advice here').not.toContain(
      'useAppRoleAtRuntime = false',
    )
    expect(r.out, 'the consequence of continuing has to be stated, not assumed').toContain('readiness probe')
    expect(r.out).toContain('keeps the previous revision')
  })

  it('…and a WORKING runtime credential is still exit 1 — a blip must not gate a deploy', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DATABASE_URL: appUrl(PW_ROTATED),
    })
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain('TOKENSCOPE_APP_DB_PASSWORD')
    expect(r.out).toContain('nothing was committed')
    expect(r.out, 'the runtime is fine, so the boot must not be aborted').toContain('still authenticates')
  })
})

describe.skipIf(ON_SHARED_CLUSTER)('provisioning serialises across replicas', () => {
  it('waits on the advisory lock another replica holds, then completes when it is released', async () => {
    const holder = postgres(t.url, { max: 1, idle_timeout: 5 })
    let run: Promise<RunResult> | undefined
    try {
      await holder`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`

      const newPw = '9a1e-lock-race#pw'
      run = runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: newPw,
        TOKENSCOPE_ROTATE_APP_DB_PASSWORD: 'true',
      })

      let waiters = 0
      for (let i = 0; i < 60 && waiters === 0; i++) {
        const [row] = await t.client<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks
           WHERE locktype = 'advisory' AND classid = ${RLS_PROVISION_LOCK_CLASS}
             AND objid = ${RLS_PROVISION_LOCK_KEY} AND NOT granted
        `
        waiters = row?.n ?? 0
        if (waiters === 0) await new Promise((done) => setTimeout(done, 500))
      }
      expect(waiters, 'the run must be WAITING on the provisioning lock, not merely slow').toBeGreaterThan(0)

      const early = appClient(newPw)
      try {
        await expect(early`SELECT 1 AS ok`).rejects.toThrow()
      } finally {
        await early.end({ timeout: 5 }).catch(() => undefined)
      }

      await holder`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`
      const r = await run
      run = undefined
      expect(r.code, r.out).toBe(0)

      const after = appClient(newPw)
      try {
        const [who] = await after<{ me: string }[]>`SELECT current_user::text AS me`
        expect(who!.me).toBe(APP_DB_ROLE)
      } finally {
        await after.end({ timeout: 5 })
      }

      const restore = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
        TOKENSCOPE_ROTATE_APP_DB_PASSWORD: 'true',
      })
      expect(restore.code, restore.out).toBe(0)
    } finally {
      await holder.end({ timeout: 5 }).catch(() => undefined)
      await run?.catch(() => undefined)
    }
  }, 120_000)

  it('times out on the LOCK, not on the statement bound, and says so with the right SQLSTATE', async () => {
    const holder = postgres(t.url, { max: 1 })
    try {
      await holder`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`
      const started = Date.now()
      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
      })
      const waited = (Date.now() - started) / 1000

      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('another replica holds the provisioning lock')
      expect(r.out, '55P03 = lock_timeout; 57014 would mean the wait was cut short').toContain('SQLSTATE 55P03')
      const claimed = Number(r.out.match(/did not release it within (\d+)s/)![1])
      expect(waited, `it claims ${claimed}s, so it must have waited at least that`).toBeGreaterThanOrEqual(claimed)
    } finally {
      await holder`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      await holder.end({ timeout: 5 }).catch(() => undefined)
    }
  }, 120_000)
})

describe.skipIf(ON_SHARED_CLUSTER)('a pre-existing role is converged to the promised posture', () => {
  it('clears SUPERUSER, BYPASSRLS and INHERIT, and verifies the result', async () => {
    await t.client.unsafe(`ALTER ROLE ${APP_DB_ROLE} SUPERUSER BYPASSRLS INHERIT`)
    expect(await appRoleRow()).toMatchObject({ issuper: true, bypassrls: true, inherits: true })

    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('verified')
    expect(await appRoleRow()).toMatchObject({
      canlogin: true,
      issuper: false,
      bypassrls: false,
      inherits: false,
    })
  })

  it('REFUSES a role that inherits the table owner — and does so before rotating anything', async () => {
    await t.client.unsafe(`
      ALTER ROLE ${APP_DB_ROLE} INHERIT;
      GRANT ${tableOwner} TO ${APP_DB_ROLE};
    `)
    try {
      const [before] = await t.client<{ inheritopt: boolean; usage: boolean }[]>`
        SELECT m.inherit_option AS inheritopt,
               pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'USAGE') AS usage
          FROM pg_auth_members m
          JOIN pg_roles g ON g.oid = m.roleid
          JOIN pg_roles u ON u.oid = m.member
         WHERE g.rolname = ${tableOwner} AND u.rolname = ${APP_DB_ROLE}
      `
      expect(before!.inheritopt, 'the grant took its INHERIT from rolinherit at grant time').toBe(true)
      expect(before!.usage, 'membership of the owner IS the owner bypass').toBe(true)

      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: 'never-committed-owner-grant',
      })
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('refusing to provision')
      expect(r.out).toContain('can reach the owner of')
      expect(r.out, 'and by WHICH route, because the fix differs').toContain('by INHERIT')
      expect(r.out, 'it must not claim NOINHERIT would fix this').toContain('NOINHERIT does NOT clear it')

      await t.client.unsafe(`ALTER ROLE ${APP_DB_ROLE} NOINHERIT`)
      const [after] = await t.client<{ rolinherit: boolean; inheritopt: boolean; usage: boolean }[]>`
        SELECT u.rolinherit, m.inherit_option AS inheritopt,
               pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'USAGE') AS usage
          FROM pg_auth_members m
          JOIN pg_roles g ON g.oid = m.roleid
          JOIN pg_roles u ON u.oid = m.member
         WHERE g.rolname = ${tableOwner} AND u.rolname = ${APP_DB_ROLE}
      `
      expect(after!.rolinherit, 'the ROLE attribute did change').toBe(false)
      expect(after!.inheritopt, 'the GRANT option did NOT — this is the whole point').toBe(true)
      expect(after!.usage, 'so the owner bypass survives NOINHERIT').toBe(true)

      const attempted = appClient('never-committed-owner-grant')
      try {
        await expect(attempted`SELECT 1 AS ok`).rejects.toThrow()
      } finally {
        await attempted.end({ timeout: 5 }).catch(() => undefined)
      }
    } finally {
      await t.client.unsafe(`REVOKE ${tableOwner} FROM ${APP_DB_ROLE}`).catch(() => undefined)
    }
  })

  it('REFUSES a SET-only member of the table owner — measured as a real bypass first', async () => {
    await t.client.unsafe(`
      ALTER ROLE ${APP_DB_ROLE} NOINHERIT;
      GRANT ${tableOwner} TO ${APP_DB_ROLE} WITH INHERIT FALSE, SET TRUE;
    `)
    try {
      const [modes] = await t.client<{ member: boolean; usage: boolean; setmode: boolean }[]>`
        SELECT pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'MEMBER') AS member,
               pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'USAGE')  AS usage,
               pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'SET')    AS setmode
      `
      expect(modes!.member, 'it IS a member').toBe(true)
      expect(modes!.usage, 'and USAGE says no — which is why the old check passed it').toBe(false)
      expect(modes!.setmode, 'while SET says yes').toBe(true)

      await t.client.unsafe(`ALTER TABLE cou_owner ENABLE ROW LEVEL SECURITY`)
      const app = appClient(PW_ROTATED)
      try {
        const asApp = await app`SELECT id FROM cou_owner WHERE id = ${OWNER_GRANT_ID}::uuid`
        expect(asApp, 'bound by RLS while it is itself').toHaveLength(0)
        await app.unsafe(`SET ROLE ${tableOwner}`)
        const asOwner = await app`SELECT id FROM cou_owner WHERE id = ${OWNER_GRANT_ID}::uuid`
        expect(asOwner, 'and every policy is inert one statement later').toHaveLength(1)
      } finally {
        await app.end({ timeout: 5 }).catch(() => undefined)
        await t.client.unsafe(`ALTER TABLE cou_owner DISABLE ROW LEVEL SECURITY`)
      }

      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: 'never-committed-set-only',
      })
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('refusing to provision')
      expect(r.out).toContain('can reach the owner of')
      expect(r.out, 'and it names the route, which is not INHERIT').toContain('by SET ROLE')

      const attempted = appClient('never-committed-set-only')
      try {
        await expect(attempted`SELECT 1 AS ok`).rejects.toThrow()
      } finally {
        await attempted.end({ timeout: 5 }).catch(() => undefined)
      }
    } finally {
      await t.client.unsafe(`REVOKE ${tableOwner} FROM ${APP_DB_ROLE}`).catch(() => undefined)
    }
  })

  it('REFUSES a SUPERUSER role that is a member of the owner — before rotating, not after committing', async () => {
    await t.client.unsafe(`
      ALTER ROLE ${APP_DB_ROLE} SUPERUSER;
      GRANT ${tableOwner} TO ${APP_DB_ROLE} WITH INHERIT FALSE, SET TRUE;
    `)
    try {
      const [modes] = await t.client<{ issuper: boolean }[]>`
        SELECT rolsuper AS issuper FROM pg_roles WHERE rolname = ${APP_DB_ROLE}
      `
      expect(modes!.issuper).toBe(true)

      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: 'never-committed-superuser-grant',
      })
      expect(r.code, r.out).toBe(1)
      expect(r.out, 'PRE-mutation: it must be the refusal, not the verification').toContain('refusing to provision')
      expect(r.out).toContain('can reach the owner of')
      expect(r.out, 'nothing may have been committed').toContain('nothing was committed')
      expect(r.out).not.toContain('PASSWORD WAS CHANGED')

      const attempted = appClient('never-committed-superuser-grant')
      try {
        await expect(attempted`SELECT 1 AS ok`).rejects.toThrow()
      } finally {
        await attempted.end({ timeout: 5 }).catch(() => undefined)
      }
      expect(await appRoleRow(), 'and SUPERUSER was not cleared either — nothing ran').toMatchObject({
        issuper: true,
      })
    } finally {
      await t.client.unsafe(`REVOKE ${tableOwner} FROM ${APP_DB_ROLE}`).catch(() => undefined)
      await t.client.unsafe(`ALTER ROLE ${APP_DB_ROLE} NOSUPERUSER`).catch(() => undefined)
    }
  })

  it('and provisions cleanly again once the grant is gone', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('verified')
  })

  const ATTACK_SQL = `SELECT id FROM cou_owner WHERE id = '${OWNER_GRANT_ID}'::uuid`

  async function rowsAs(app: postgres.Sql, sql: string): Promise<number> {
    try {
      return (await app.unsafe(sql)).length
    } catch {
      return -1
    }
  }

  const DOWNSTREAM_OWNER = `prov_downowner_${sfx}`

  it('REFUSES an ADMIN-OPTION-only member — both pg_has_role arms say no, and it is a bypass anyway', async () => {
    await t.client.unsafe(`
      ALTER ROLE ${APP_DB_ROLE} NOINHERIT;
      CREATE ROLE ${DOWNSTREAM_OWNER} NOLOGIN NOINHERIT;
      CREATE TABLE admin_only_probe (id int PRIMARY KEY);
      INSERT INTO admin_only_probe VALUES (1);
      ALTER TABLE admin_only_probe OWNER TO ${DOWNSTREAM_OWNER};
      ALTER TABLE admin_only_probe ENABLE ROW LEVEL SECURITY;
      GRANT ${DOWNSTREAM_OWNER} TO ${APP_DB_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE;
    `)
    try {
      const [modes] = await t.client<{ usage: boolean; setmode: boolean; issuper: boolean }[]>`
        SELECT pg_has_role(${APP_DB_ROLE}::name, ${DOWNSTREAM_OWNER}::name, 'USAGE') AS usage,
               pg_has_role(${APP_DB_ROLE}::name, ${DOWNSTREAM_OWNER}::name, 'SET')   AS setmode,
               (SELECT rolsuper FROM pg_roles WHERE rolname = ${DOWNSTREAM_OWNER}) AS issuper
      `
      expect(modes!.usage, 'USAGE says no').toBe(false)
      expect(modes!.setmode, 'and so does SET — neither arm can see this').toBe(false)
      expect(modes!.issuper, 'the owner must NOT be a superuser or the escalation is refused').toBe(false)

      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: 'never-committed-admin-only',
      })
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('refusing to provision')
      expect(r.out).toContain('admin_only_probe')
      expect(r.out, 'and it names the option that makes it reachable').toContain('by ADMIN OPTION')

      const app = appClient(PW_ROTATED)
      try {
        expect(await rowsAs(app, 'SELECT id FROM admin_only_probe'), 'bound by RLS while it is itself').toBe(0)
        expect(await rowsAs(app, `SET ROLE ${DOWNSTREAM_OWNER}`), 'and it may not SET ROLE directly').toBe(-1)
        expect(
          await rowsAs(app, `GRANT ${DOWNSTREAM_OWNER} TO ${APP_DB_ROLE} WITH SET TRUE`),
          'but ADMIN OPTION lets it grant itself SET',
        ).toBe(0)
        expect(await rowsAs(app, `SET ROLE ${DOWNSTREAM_OWNER}`), 'and then it may become the owner').toBe(0)
        expect(await rowsAs(app, 'SELECT id FROM admin_only_probe'), 'and every policy is inert').toBe(1)
      } finally {
        await app.end({ timeout: 5 }).catch(() => undefined)
      }
    } finally {
      await t.client.unsafe(`DROP TABLE IF EXISTS admin_only_probe`).catch(() => undefined)
      await t.client.unsafe(`REVOKE ${DOWNSTREAM_OWNER} FROM ${APP_DB_ROLE}`).catch(() => undefined)
      await t.client.unsafe(`DROP OWNED BY ${DOWNSTREAM_OWNER}`).catch(() => undefined)
      await t.client.unsafe(`DROP ROLE IF EXISTS ${DOWNSTREAM_OWNER}`).catch(() => undefined)
    }
  })

  it('PROVISIONS NORMALLY through a grant that can neither inherit, SET ROLE nor re-grant', async () => {
    await t.client.unsafe(`
      ALTER ROLE ${APP_DB_ROLE} NOINHERIT;
      GRANT ${tableOwner} TO ${APP_DB_ROLE} WITH INHERIT FALSE, SET FALSE, ADMIN FALSE;
    `)
    try {
      const [modes] = await t.client<{ member: boolean }[]>`
        SELECT pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'MEMBER') AS member
      `
      expect(modes!.member, 'it IS a member — which is exactly why the naive walk refused').toBe(true)

      await t.client.unsafe(`ALTER TABLE cou_owner ENABLE ROW LEVEL SECURITY`)
      const app = appClient(PW_ROTATED)
      try {
        expect(await rowsAs(app, ATTACK_SQL), 'no inherited privileges').toBe(0)
        expect(await rowsAs(app, `SET ROLE ${tableOwner}`), 'no SET ROLE').toBe(-1)
        expect(
          await rowsAs(app, `GRANT ${tableOwner} TO ${APP_DB_ROLE} WITH SET TRUE`),
          'and no ADMIN OPTION to escalate with',
        ).toBe(-1)
      } finally {
        await app.end({ timeout: 5 }).catch(() => undefined)
        await t.client.unsafe(`ALTER TABLE cou_owner DISABLE ROW LEVEL SECURITY`)
      }

      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
      })
      expect(r.code, r.out).toBe(0)
      expect(r.out, 'a grant Postgres does not honour is not a bypass').not.toContain('refusing to provision')
      expect(r.out).toContain('verified')
    } finally {
      await t.client.unsafe(`REVOKE ${tableOwner} FROM ${APP_DB_ROLE}`).catch(() => undefined)
    }
  })

  const MID = `prov_mid_${sfx}`

  it('REFUSES a SET → INHERIT chain, which no pg_has_role arm can see', async () => {
    await t.client.unsafe(`
      ALTER ROLE ${APP_DB_ROLE} NOINHERIT;
      CREATE ROLE ${MID} NOLOGIN NOINHERIT;
      GRANT ${tableOwner} TO ${MID} WITH INHERIT TRUE, SET FALSE;
      GRANT ${MID} TO ${APP_DB_ROLE} WITH INHERIT FALSE, SET TRUE;
    `)
    try {
      const [modes] = await t.client<{ usage: boolean; setmode: boolean }[]>`
        SELECT pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'USAGE') AS usage,
               pg_has_role(${APP_DB_ROLE}::name, ${tableOwner}::name, 'SET')   AS setmode
      `
      expect(modes!.usage).toBe(false)
      expect(modes!.setmode, 'the chain is invisible to both arms').toBe(false)

      await t.client.unsafe(`ALTER TABLE cou_owner ENABLE ROW LEVEL SECURITY`)
      const app = appClient(PW_ROTATED)
      try {
        expect(await rowsAs(app, ATTACK_SQL), 'bound by RLS while it is itself').toBe(0)
        expect(await rowsAs(app, `SET ROLE ${MID}`), 'it CAN become the middle role').toBe(0)
        expect(await rowsAs(app, ATTACK_SQL), 'and every policy is inert one SET ROLE later').toBe(1)
      } finally {
        await app.end({ timeout: 5 }).catch(() => undefined)
        await t.client.unsafe(`ALTER TABLE cou_owner DISABLE ROW LEVEL SECURITY`)
      }

      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: 'never-committed-chain',
      })
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('refusing to provision')
      expect(r.out).toContain('can reach the owner of')
    } finally {
      await t.client.unsafe(`REVOKE ${MID} FROM ${APP_DB_ROLE}`).catch(() => undefined)
      await t.client.unsafe(`REVOKE ${tableOwner} FROM ${MID}`).catch(() => undefined)
      await t.client.unsafe(`DROP ROLE IF EXISTS ${MID}`).catch(() => undefined)
    }
  })

  it('PROVISIONS NORMALLY through an INHERIT → SET chain, the one combination that does not compose', async () => {
    await t.client.unsafe(`
      ALTER ROLE ${APP_DB_ROLE} NOINHERIT;
      CREATE ROLE ${MID} NOLOGIN NOINHERIT;
      GRANT ${tableOwner} TO ${MID} WITH INHERIT FALSE, SET TRUE;
      GRANT ${MID} TO ${APP_DB_ROLE} WITH INHERIT TRUE, SET FALSE;
    `)
    try {
      await t.client.unsafe(`ALTER TABLE cou_owner ENABLE ROW LEVEL SECURITY`)
      const app = appClient(PW_ROTATED)
      try {
        expect(await rowsAs(app, ATTACK_SQL), 'nothing inherited').toBe(0)
        expect(await rowsAs(app, `SET ROLE ${MID}`), 'and it cannot become the middle role').toBe(-1)
        expect(await rowsAs(app, `SET ROLE ${tableOwner}`), 'nor the owner').toBe(-1)
      } finally {
        await app.end({ timeout: 5 }).catch(() => undefined)
        await t.client.unsafe(`ALTER TABLE cou_owner DISABLE ROW LEVEL SECURITY`)
      }

      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
      })
      expect(r.code, r.out).toBe(0)
      expect(r.out).not.toContain('refusing to provision')
      expect(r.out).toContain('verified')
    } finally {
      await t.client.unsafe(`REVOKE ${MID} FROM ${APP_DB_ROLE}`).catch(() => undefined)
      await t.client.unsafe(`REVOKE ${tableOwner} FROM ${MID}`).catch(() => undefined)
      await t.client.unsafe(`DROP ROLE IF EXISTS ${MID}`).catch(() => undefined)
    }
  })

  it('a CREATEROLE-only caller may not state NOSUPERUSER/NOBYPASSRLS at all — the reason they are conditional', async () => {
    await t.client.unsafe(`CREATE ROLE ${PLAIN_CREATEROLE} LOGIN PASSWORD '${FIXTURE_PW}' CREATEROLE NOINHERIT`)
    const caller = postgres(roleUrl(PLAIN_CREATEROLE, FIXTURE_PW), { max: 1, idle_timeout: 5 })
    await caller.unsafe(`CREATE ROLE ${PLAIN_CREATEROLE}_target NOLOGIN`)
    const detailOf = async (ddl: string): Promise<string> => {
      try {
        await caller.unsafe(ddl)
        return ''
      } catch (err) {
        const e = err as { message?: string; detail?: string }
        return `${e.message ?? ''} | ${e.detail ?? ''}`
      }
    }
    try {
      expect(await detailOf(`ALTER ROLE ${PLAIN_CREATEROLE}_target NOSUPERUSER`)).toMatch(
        /permission denied to alter role \| Only roles with the SUPERUSER attribute/,
      )
      expect(await detailOf(`ALTER ROLE ${PLAIN_CREATEROLE}_target NOBYPASSRLS`)).toMatch(
        /permission denied to alter role \| Only roles with the BYPASSRLS attribute/,
      )
      expect(await detailOf(`ALTER ROLE ${PLAIN_CREATEROLE}_target WITH LOGIN NOINHERIT`)).toBe('')
    } finally {
      await caller.end({ timeout: 5 }).catch(() => undefined)
      await t.client.unsafe(`
        DROP ROLE IF EXISTS ${PLAIN_CREATEROLE}_target;
        DROP ROLE IF EXISTS ${PLAIN_CREATEROLE};
      `)
    }
  })
})

async function whileBlocking<T>(lockStatement: string, body: () => Promise<T>): Promise<T> {
  const blocker = postgres(t.url, { max: 1, idle_timeout: 5 })
  try {
    let release = (): void => undefined
    const held = new Promise<void>((r) => (release = r))
    const taken = new Promise<void>((done) => {
      void blocker
        .begin(async (tx) => {
          await tx.unsafe(lockStatement)
          done()
          await held
        })
        .catch(() => done())
    })
    await taken
    try {
      return await body()
    } finally {
      release()
    }
  } finally {
    await blocker.end({ timeout: 5 }).catch(() => undefined)
  }
}

describe.skipIf(ON_SHARED_CLUSTER)('the whole run is one transaction', () => {
  const BLOCKER_ROLE = `prov_grantblock_${sfx}`

  beforeAll(async () => {
    await t.client.unsafe(`CREATE ROLE ${BLOCKER_ROLE} NOLOGIN`)
  })
  afterAll(async () => {
    await t.client.unsafe(`DROP OWNED BY ${BLOCKER_ROLE}`).catch(() => undefined)
    await t.client.unsafe(`DROP ROLE IF EXISTS ${BLOCKER_ROLE}`).catch(() => undefined)
  })

  it('a failure AFTER the password statement rolls the PASSWORD back too', async () => {
    const r = await whileBlocking(`GRANT USAGE ON SCHEMA public TO ${BLOCKER_ROLE}`, () =>
      runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: 'never-committed-9a1e',
        TOKENSCOPE_ROTATE_APP_DB_PASSWORD: 'true',
      }),
    )

    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain('nothing was committed')
    expect(r.out, 'the failure must be the lock timeout at the first GRANT').toMatch(/lock timeout/i)

    const attempted = appClient('never-committed-9a1e')
    try {
      await expect(attempted`SELECT 1 AS ok`).rejects.toThrow()
    } finally {
      await attempted.end({ timeout: 5 }).catch(() => undefined)
    }
    const previous = appClient(PW_ROTATED)
    try {
      const [who] = await previous<{ me: string }[]>`SELECT current_user::text AS me`
      expect(who!.me).toBe(APP_DB_ROLE)
    } finally {
      await previous.end({ timeout: 5 })
    }
  }, 90_000)
})

describe.skipIf(ON_SHARED_CLUSTER)('the startup deadline fires mid-run and still classifies the credential', () => {
  const SHORT_BUDGET = '2000'

  it('fires while waiting on the provisioning lock, and reports honestly', async () => {
    const holder = postgres(t.url, { max: 1 })
    try {
      await holder`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`
      const started = Date.now()
      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
        TOKENSCOPE_PROVISION_BUDGET_MS: SHORT_BUDGET,
      })
      const elapsed = Date.now() - started

      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('BUDGET EXCEEDED')
      expect(r.out).toContain('did not finish within 2s')
      expect(elapsed, 'LOCK_WAIT is 15s; a run that took that long ended on the lock, not the deadline').toBeLessThan(
        12_000,
      )
      expect(r.out, 'the lock wait never completed, so no transaction can have started').toContain(
        'nothing was committed',
      )
      expect(r.out).not.toContain('OUTCOME IS UNKNOWN')
    } finally {
      await holder`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      await holder.end({ timeout: 5 }).catch(() => undefined)
    }
  }, 60_000)

  it('still reaches the credential classifier, so a deadline can exit 3', async () => {
    const holder = postgres(t.url, { max: 1 })
    try {
      await holder`SELECT pg_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`
      const r = await runProvision({
        DATABASE_URL: t.url,
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
        TOKENSCOPE_APP_DATABASE_URL: appUrl('9a1e-not-the-password'),
        TOKENSCOPE_PROVISION_BUDGET_MS: SHORT_BUDGET,
      })
      expect(r.out).toContain('BUDGET EXCEEDED')
      expect(r.code, r.out).toBe(3)
      expect(r.out).toContain('the server REFUSED the credential')
      expect(r.out, 'and the recovery an operator can actually perform').toContain('useAppRoleAtRuntime = false')
    } finally {
      await holder`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${RLS_PROVISION_LOCK_KEY}::int)`.catch(
        () => undefined,
      )
      await holder.end({ timeout: 5 }).catch(() => undefined)
    }
  }, 60_000)

  it('says the outcome is UNKNOWN when it fires with the transaction still open', async () => {
    const blockerRole = `prov_deadlineblock_${sfx}`
    await t.client.unsafe(`CREATE ROLE ${blockerRole} NOLOGIN`)
    try {
      const r = await whileBlocking(`GRANT USAGE ON SCHEMA public TO ${blockerRole}`, () =>
        runProvision({
          DATABASE_URL: t.url,
          TOKENSCOPE_PROVISION_APP_ROLE: 'true',
          TOKENSCOPE_APP_DB_PASSWORD: PW_ROTATED,
          TOKENSCOPE_ROTATE_APP_DB_PASSWORD: 'true',
          TOKENSCOPE_PROVISION_BUDGET_MS: SHORT_BUDGET,
        }),
      )
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('BUDGET EXCEEDED')
      expect(r.out, 'the honest answer for the commit window').toContain('OUTCOME IS UNKNOWN')
      expect(r.out, 'claiming this rolled back would be a false statement about the database').not.toContain(
        'nothing was committed',
      )
      expect(r.out).toContain('if it rolled back')
    } finally {
      await t.client.unsafe(`DROP OWNED BY ${blockerRole}`).catch(() => undefined)
      await t.client.unsafe(`DROP ROLE IF EXISTS ${blockerRole}`).catch(() => undefined)
    }
  }, 60_000)
})

describe.skipIf(ON_SHARED_CLUSTER)('dormant provisioning still refuses to boot on a broken runtime credential', () => {
  it('exit 3 when TOKENSCOPE_APP_DATABASE_URL is set and broken, with no opt-in at all', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_APP_DATABASE_URL: appUrl('9a1e-not-the-password'),
    })
    expect(r.code, r.out).toBe(3)
    expect(r.out, 'it must say it was dormant, or the operator hunts for a provisioning failure').toContain('dormant')
    expect(r.out).toContain('the server REFUSED the credential')
    expect(r.out).toContain('useAppRoleAtRuntime = false')
    expect(r.out, 'nothing may be written on a dormant path').toContain('Nothing was written')
  })

  it('exit 0, and says what it probed, when that credential works', async () => {
    const r = await runProvision({
      DATABASE_URL: t.url,
      TOKENSCOPE_APP_DATABASE_URL: appUrl(PW_ROTATED),
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('dormant')
    expect(r.out).toContain(`it authenticates as '${APP_DB_ROLE}'`)
  })

  it('and with no runtime URL it is still a pure no-op — the state every environment is in', async () => {
    const before = await rlsPosture()
    const r = await runProvision({ DATABASE_URL: t.url })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('Nothing was read or written')
    expect(await rlsPosture()).toEqual(before)
  })
})

describe.skipIf(ON_SHARED_CLUSTER)('the runtime pools take the app role only when it is configured', () => {
  const saved = { db: process.env.DATABASE_URL, app: process.env.TOKENSCOPE_APP_DATABASE_URL }

  afterAll(() => {
    if (saved.db === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = saved.db
    if (saved.app === undefined) delete process.env.TOKENSCOPE_APP_DATABASE_URL
    else process.env.TOKENSCOPE_APP_DATABASE_URL = saved.app
  })

  it('the request pool (getDb) connects as the app role when the URL is set, and as the owner when it is not', async () => {
    process.env.DATABASE_URL = t.url
    process.env.TOKENSCOPE_APP_DATABASE_URL = appUrl(PW_ROTATED)
    vi.resetModules()
    const withApp = (await import('../../../server/db/index')).getDb()
    try {
      const [row] = await withApp.execute<{ me: string }>(sql`SELECT current_user::text AS me`)
      expect(row!.me).toBe(APP_DB_ROLE)
    } finally {
      await withApp.$client.end({ timeout: 5 })
    }

    delete process.env.TOKENSCOPE_APP_DATABASE_URL
    vi.resetModules()
    const withOwner = (await import('../../../server/db/index')).getDb()
    try {
      const [row] = await withOwner.execute<{ me: string }>(sql`SELECT current_user::text AS me`)
      expect(row!.me).not.toBe(APP_DB_ROLE)
    } finally {
      await withOwner.$client.end({ timeout: 5 })
    }
  })

  it('the worker pool (getWorkerDb) does the same AND keeps its lane identity', async () => {
    process.env.DATABASE_URL = t.url
    process.env.TOKENSCOPE_APP_DATABASE_URL = appUrl(PW_ROTATED)
    vi.resetModules()
    const worker = await (await import('../../../server/db/worker-db')).getWorkerDb()
    try {
      const [row] = await worker.execute<{ me: string; role: string; tz: string }>(sql`
        SELECT current_user::text AS me,
               current_setting('app.user_role', true) AS role,
               current_setting('TimeZone') AS tz
      `)
      expect(row!.me).toBe(APP_DB_ROLE)
      expect(row!.role).toBe('global-finops')
      expect(row!.tz).toBe('UTC')
    } finally {
      await worker.$client.end({ timeout: 5 })
    }

    delete process.env.TOKENSCOPE_APP_DATABASE_URL
    vi.resetModules()
    const owner = await (await import('../../../server/db/worker-db')).getWorkerDb()
    try {
      const [row] = await owner.execute<{ me: string }>(sql`SELECT current_user::text AS me`)
      expect(row!.me).not.toBe(APP_DB_ROLE)
    } finally {
      await owner.$client.end({ timeout: 5 })
    }
  })
})

describe.skipIf(ON_SHARED_CLUSTER)('provisioning agrees with the probe: SET ROLE when that is the only route', () => {
  afterAll(async () => {
    for (const stmt of [
      `DROP OWNED BY ${APP_DB_ROLE}`,
      `DROP ROLE IF EXISTS ${APP_DB_ROLE}`,
      `DROP OWNED BY ${SETROLE_OWNER}`,
      `REVOKE ${tableOwner} FROM ${SETROLE_OWNER}`,
      `DROP ROLE IF EXISTS ${SETROLE_OWNER}`,
      `DROP OWNED BY ${SETROLE_ADMIN}`,
      `DROP ROLE IF EXISTS ${SETROLE_ADMIN}`,
    ]) {
      await t.client.unsafe(stmt).catch(() => undefined)
    }
  })

  it('SET ROLEs for the role DDL, RESETs for the grants, and comes out verified', async () => {
    await t.client.unsafe(`
      DROP OWNED BY ${APP_DB_ROLE};
      DROP ROLE IF EXISTS ${APP_DB_ROLE};
      CREATE ROLE ${SETROLE_ADMIN} NOLOGIN CREATEROLE;
      CREATE ROLE ${SETROLE_OWNER} LOGIN PASSWORD '${FIXTURE_PW}' NOINHERIT;
      GRANT ${SETROLE_ADMIN} TO ${SETROLE_OWNER};
      GRANT ${tableOwner} TO ${SETROLE_OWNER} WITH INHERIT TRUE, SET FALSE;
      GRANT USAGE, CREATE ON SCHEMA public TO ${SETROLE_OWNER} WITH GRANT OPTION;
    `)

    const asOwner = postgres(roleUrl(SETROLE_OWNER, FIXTURE_PW), { max: 1, idle_timeout: 5 })
    try {
      const [attrs] = await asOwner<{ issuper: boolean; cancreate: boolean }[]>`
        SELECT rolsuper AS issuper, rolcreaterole AS cancreate FROM pg_roles WHERE rolname = current_user
      `
      expect(attrs).toMatchObject({ issuper: false, cancreate: false })
      await expect(asOwner.unsafe(`CREATE ROLE ${SETROLE_ADMIN}_nope NOLOGIN`)).rejects.toThrow(
        /permission denied to create role/,
      )
    } finally {
      await asOwner.end({ timeout: 5 }).catch(() => undefined)
    }

    const r = await runProvision({
      DATABASE_URL: roleUrl(SETROLE_OWNER, FIXTURE_PW),
      TOKENSCOPE_PROVISION_APP_ROLE: 'true',
      TOKENSCOPE_APP_DB_PASSWORD: PW_SETROLE,
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`basis: set-role via ${SETROLE_ADMIN}`)
    expect(r.out).toContain('verified')

    const app = appClient(PW_SETROLE)
    try {
      const [who] = await app<{ me: string }[]>`SELECT current_user::text AS me`
      expect(who!.me).toBe(APP_DB_ROLE)
      await expect(app`SELECT count(*) FROM teammate`).resolves.toBeDefined()
    } finally {
      await app.end({ timeout: 5 })
    }
  }, 120_000)

  it('a connection with no route to CREATEROLE at all fails with a named cause, not a raw permission error', async () => {
    const noRoute = `prov_noroute_${sfx}`
    await t.client.unsafe(`
      CREATE ROLE ${noRoute} LOGIN PASSWORD '${FIXTURE_PW}' NOINHERIT;
      GRANT ${tableOwner} TO ${noRoute} WITH INHERIT TRUE, SET FALSE;
    `)
    try {
      const r = await runProvision({
        DATABASE_URL: roleUrl(noRoute, FIXTURE_PW),
        TOKENSCOPE_PROVISION_APP_ROLE: 'true',
        TOKENSCOPE_APP_DB_PASSWORD: PW_SETROLE,
      })
      expect(r.code, r.out).toBe(1)
      expect(r.out).toContain('cannot create roles')
      expect(r.out).toContain('SET ROLE')
    } finally {
      await t.client.unsafe(`REVOKE ${tableOwner} FROM ${noRoute}; DROP ROLE IF EXISTS ${noRoute};`)
    }
  })
})
