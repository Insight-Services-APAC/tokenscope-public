// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const MIGRATION = '0268_finops_report_grant.sql'
const FUTURE = '2099-06-30T00:00:00Z'
const PAST = '2020-01-01T00:00:00Z'

type Sql = ReturnType<typeof postgres>

let anchor: TestDb
let db: Sql
let dbName = ''
let regionId = ''
let unitId = ''
const ids: Record<string, string> = {}

const PEOPLE = {
  plain: { role: 'finops' },
  elevated: { role: 'finops' },
  lapsed: { role: 'finops' },
  inactive: { role: 'finops', active: false },
  provisional: { role: 'finops', provisional: true },
  owner: { role: 'finops' },
  manager: { role: 'manager' },
  admin: { role: 'platform-admin' },
  regionAdmin: { role: 'admin' },
  developer: { role: 'developer' },
} as const satisfies Record<string, { role: string; active?: boolean; provisional?: boolean }>
type Who = keyof typeof PEOPLE
const EVERYONE = Object.keys(PEOPLE) as Who[]
const HOLDERS = EVERYONE.filter((k) => PEOPLE[k].role === 'finops')
const OTHERS = EVERYONE.filter((k) => PEOPLE[k].role !== 'finops')

const migrate = async () => {
  await db.unsafe(await readFile(join('drizzle/migrations', MIGRATION), 'utf8'))
}

const roleOf = async (who: Who) =>
  (await db<{ role: string }[]>`SELECT role FROM teammate WHERE id = ${ids[who]!}::uuid`)[0]!.role

const grantsOf = async (who: Who) =>
  await db<{ permission: string; granted_by: string | null; expires: string | null; revoked: boolean }[]>`
    SELECT permission, granted_by::text AS granted_by, revoked_at IS NOT NULL AS revoked,
           to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires
      FROM report_access_grant WHERE teammate_id = ${ids[who]!}::uuid ORDER BY permission, granted_at`

const migrationAudit = async (who: Who) =>
  await db<{ event_type: string; actor: string | null; payload: Record<string, unknown> }[]>`
    SELECT event_type, actor_teammate_id::text AS actor, payload FROM audit_event
     WHERE actor_system = 'migration:0268' AND subject_id = ${ids[who]!}::uuid ORDER BY event_type`

beforeAll(async () => {
  anchor = await startTestDb()
  dbName = `tokenscope_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const root = postgres(anchor.url, { max: 1 })
  try {
    await root.unsafe(`CREATE DATABASE ${dbName}`)
  } finally {
    await root.end({ timeout: 5 })
  }
  const url = new URL(anchor.url)
  url.pathname = `/${dbName}`
  db = postgres(url.toString(), { max: 4, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
  await applyMigrations(db, { before: MIGRATION })

  ;[{ id: regionId }] = await db<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('mig', 'MIG') RETURNING id::text AS id`
  ;[{ id: unitId }] = await db<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'mig'::ltree, 'default', 'MIG', 'bu', true) RETURNING id::text AS id`
  for (const [n, who] of EVERYONE.entries()) {
    const p: { role: string; active?: boolean; provisional?: boolean } = PEOPLE[who]
    ids[who] = `9a1e0000-0000-4000-8000-0000268a${String(n + 1).padStart(4, '0')}`
    await db`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active, provisional)
      VALUES (${ids[who]!}::uuid, ${'oid-' + who}, ${who + '@mig.test'}, ${who}, ${regionId}::uuid,
              ${unitId}::uuid, ${p.role}, ${p.active ?? true}, ${p.provisional ?? false})`
  }
  await db`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unitId}::uuid, ${ids.owner!}::uuid)`
  await db`INSERT INTO report_access_grant (teammate_id, permission, granted_by, granted_at, expires_at) VALUES
    (${ids.elevated!}::uuid, 'operational', ${ids.admin!}::uuid, '2019-01-01T00:00:00Z', ${FUTURE}::timestamptz),
    (${ids.elevated!}::uuid, 'finance', ${ids.admin!}::uuid, '2019-01-01T00:00:00Z', NULL),
    (${ids.lapsed!}::uuid, 'finance', ${ids.admin!}::uuid, '2019-01-01T00:00:00Z', ${PAST}::timestamptz)`
  await db`DELETE FROM governance_setting WHERE key = 'finops.named_people'`
  await db`INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric)
    VALUES ('finops.named_people', 'platform', NULL, 0)`

  await migrate()
}, 240_000)

afterAll(async () => {
  if (db) await db.end({ timeout: 5 })
  if (anchor) {
    const root = postgres(anchor.url, { max: 1 })
    try {
      if (dbName) await root.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
    } finally {
      await root.end({ timeout: 5 })
    }
    await stopTestDb(anchor)
  }
}, 60_000)

describe('0268: every finops role holder becomes a Developer with a FinOps report grant', () => {
  it.each(HOLDERS)('%s: a Developer, with one finops grant, no end date, granted by the system', async (who) => {
    expect(await roleOf(who)).toBe('developer')
    const finops = (await grantsOf(who)).filter((g) => g.permission === 'finops')
    expect(finops).toEqual([{ permission: 'finops', granted_by: null, expires: null, revoked: false }])
  })

  it('leaves everyone else as they were, with no new grant', async () => {
    for (const who of OTHERS) {
      expect(await roleOf(who), who).toBe(PEOPLE[who].role)
      expect(await grantsOf(who), who).toEqual([])
      expect(await migrationAudit(who), who).toEqual([])
    }
  })

  it('keeps the operational and finance grants a holder already had, end dates and granter included', async () => {
    const kept = (await grantsOf('elevated')).filter((g) => g.permission !== 'finops')
    expect(kept).toEqual([
      { permission: 'finance', granted_by: ids.admin, expires: null, revoked: false },
      { permission: 'operational', granted_by: ids.admin, expires: FUTURE, revoked: false },
    ])
    const lapsed = (await grantsOf('lapsed')).filter((g) => g.permission !== 'finops')
    expect(lapsed).toEqual([{ permission: 'finance', granted_by: ids.admin, expires: PAST, revoked: false }])
  })

  it('records the role change and the grant for each holder, from the migration and no person', async () => {
    for (const who of HOLDERS) {
      const rows = await migrationAudit(who)
      expect(rows.map((r) => [r.event_type, r.actor]), who).toEqual([
        ['report-access-granted', null],
        ['teammate-role-changed', null],
      ])
      expect(rows[0]!.payload).toMatchObject({ before: null, after: { permission: 'finops', expires_at: null } })
      expect(rows[1]!.payload).toMatchObject({ previousRole: 'finops', newRole: 'developer', targetEmail: `${who}@mig.test` })
    }
  })

  it('refuses to store the role again, on a new person or an existing one', async () => {
    await expect(
      db`UPDATE teammate SET role = 'finops' WHERE id = ${ids.developer!}::uuid`,
    ).rejects.toMatchObject({ code: '23514', constraint_name: 'teammate_role_not_finops_check' })
    await expect(
      db`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role)
        VALUES ('oid-new', 'new@mig.test', 'new', ${regionId}::uuid, ${unitId}::uuid, 'finops')`,
    ).rejects.toMatchObject({ code: '23514', constraint_name: 'teammate_role_not_finops_check' })
    const [c] = await db<{ ok: boolean }[]>`
      SELECT convalidated AS ok FROM pg_constraint WHERE conname = 'teammate_role_not_finops_check'`
    expect(c!.ok).toBe(true)
  })

  it('accepts the three permissions and no other', async () => {
    await expect(
      db`INSERT INTO report_access_grant (teammate_id, permission) VALUES (${ids.developer!}::uuid, 'everything')`,
    ).rejects.toMatchObject({ code: '23514', constraint_name: 'report_access_grant_permission_check' })
  })

  it('removes the named-people setting row', async () => {
    expect(await db`SELECT 1 FROM governance_setting WHERE key = 'finops.named_people'`).toHaveLength(0)
  })

  it('changes nothing when it runs again, and never brings back a grant an Admin has revoked', async () => {
    await db`UPDATE report_access_grant SET revoked_at = now(), revoked_by = ${ids.admin!}::uuid
      WHERE teammate_id = ${ids.plain!}::uuid AND permission = 'finops'`
    const snapshot = async () => ({
      roles: await db`SELECT id::text, role FROM teammate ORDER BY id`,
      grants: await db`SELECT * FROM report_access_grant ORDER BY id`,
      audit: await db`SELECT id::text FROM audit_event ORDER BY id`,
    })
    const before = await snapshot()
    await migrate()
    await migrate()
    expect(await snapshot()).toEqual(before)
    expect((await grantsOf('plain')).filter((g) => !g.revoked)).toEqual([])
  })
})
