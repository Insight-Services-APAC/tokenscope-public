// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const FIRST = '0198_count_everyone_schema.sql'
const DAY = '2026-10-05'
const DAY_DISMISSED = '2026-10-06'
const DAY_UNDECIDED = '2026-10-07'
const DAY_TAGGED = '2026-10-08'

type Sql = ReturnType<typeof postgres>

let anchor: TestDb
let db: Sql
let dbName = ''
let region = ''
let unit = ''
let project = ''
let alice = ''
let bob = ''
let legacyInstance = ''

async function id(rows: PromiseLike<{ id: string }[]>): Promise<string> {
  const [row] = await rows
  if (!row) throw new Error('expected a row')
  return row.id
}

async function device(teammateId: string): Promise<string> {
  const instanceId = randomUUID()
  await db`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, ts_start, region_id, org_unit_id, attestation_state)
    VALUES (${instanceId}::uuid, ${'p-' + instanceId}, ${teammateId}::uuid, 'claude-code',
            '2026-09-02T08:00:00Z', ${region}::uuid, ${unit}::uuid, 'unassigned')`
  return instanceId
}

async function row(o: {
  label: string
  teammate: string
  instance: string
  conv: string | null
  onProject?: boolean
}): Promise<void> {
  await db`
    INSERT INTO attribution_record
      (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
       tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${o.instance}::uuid, ${o.teammate}::uuid, ${o.onProject ? project : null}::uuid,
            ${region}::uuid, ${unit}::uuid, ${o.onProject ? unit : null}::uuid,
            'claude-code', ${o.label}, 'output', 1000, 2, 'tier-1', 'estimated',
            ${DAY + 'T10:00:00Z'}::timestamptz, ${o.conv})`
}

async function dismissSession(teammate: string, key: string): Promise<void> {
  await db`
    INSERT INTO session_assignment (claude_session_id, teammate_id, dismissed_at, dismissed_cost_usd, source)
    VALUES (${key}, ${teammate}::uuid, now(), 2, 'manual')`
}

async function day(o: { date: string; dismissed?: boolean; onProject?: boolean }): Promise<void> {
  await db`
    INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, project_id,
       tagged_at, tagged_by, dismissed_at, dismissed_cost_usd)
    VALUES (${alice}::uuid, ${region}::uuid, ${unit}::uuid, ${o.date}::date, 'claude-code', 3, 0, 'api-reconciled',
            ${o.onProject ? project : null}::uuid,
            ${o.onProject ? '2026-10-07T09:00:00Z' : null}::timestamptz, ${o.onProject ? alice : null}::uuid,
            ${o.dismissed ? '2026-10-07T09:00:00Z' : null}::timestamptz, ${o.dismissed ? 3 : null})`
}

beforeAll(async () => {
  anchor = await startTestDb()
  dbName = `tokenscope_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const admin = postgres(anchor.url, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${dbName}`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  const url = new URL(anchor.url)
  url.pathname = `/${dbName}`
  db = postgres(url.toString(), { max: 4, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
  await applyMigrations(db, { before: FIRST })

  region = await id(db<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('bf', 'Backfill') RETURNING id::text AS id`)
  unit = await id(db<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, 'bf'::ltree, 'bf-bu', 'Backfill BU', 'bu', true) RETURNING id::text AS id`)
  project = await id(db<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('BF-P', 'h-bf-p', 'Project', 'internal', ${region}::uuid, ${unit}::uuid) RETURNING id::text AS id`)
  alice = await id(db<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-bf-alice', 'alice@bf.test', 'Alice', ${region}::uuid, ${unit}::uuid) RETURNING id::text AS id`)
  bob = await id(db<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-bf-bob', 'bob@bf.test', 'Bob', ${region}::uuid, ${unit}::uuid) RETURNING id::text AS id`)

  const aliceDevice = await device(alice)
  const bobDevice = await device(bob)
  legacyInstance = await device(alice)

  await row({ label: 'dismissed', teammate: alice, instance: aliceDevice, conv: 'conv-dismissed' })
  await row({ label: 'dismissed-on-project', teammate: alice, instance: aliceDevice, conv: 'conv-dismissed', onProject: true })
  await dismissSession(alice, 'conv-dismissed')
  await row({ label: 'someone-else', teammate: bob, instance: bobDevice, conv: 'conv-dismissed' })
  await row({ label: 'legacy-dismissed', teammate: alice, instance: legacyInstance, conv: null })
  await dismissSession(alice, legacyInstance)
  await row({ label: 'undecided', teammate: alice, instance: aliceDevice, conv: 'conv-undecided' })

  await day({ date: DAY_DISMISSED, dismissed: true })
  await day({ date: DAY_UNDECIDED })
  await day({ date: DAY_TAGGED, onProject: true })

  const applied = await applyMigrations(db, { from: FIRST })
  expect(applied[0]).toBe(FIRST)
}, 240_000)

afterAll(async () => {
  if (db) await db.end({ timeout: 5 })
  if (anchor) {
    const admin = postgres(anchor.url, { max: 1 })
    try {
      if (dbName) await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
    } finally {
      await admin.end({ timeout: 5 })
    }
    await stopTestDb(anchor)
  }
}, 60_000)

describe('mig 0198: a dismissal on record becomes the person\'s own "not on a project"', () => {
  it('on the untagged rows of the dismissed conversations, and on nothing else', async () => {
    const rows = await db<{ label: string; basis: string | null }[]>`
      SELECT model AS label, project_basis AS basis FROM attribution_record ORDER BY model`
    const basis = Object.fromEntries(rows.map((r) => [r.label, r.basis]))
    expect(basis.dismissed).toBe('person-none')
    expect(basis['legacy-dismissed']).toBe('person-none')
    expect(basis['someone-else']).toBeNull()
    expect(basis.undecided).toBeNull()
    expect(basis['dismissed-on-project']).not.toBe('person-none')
  })

  it('on a dismissed provider-recorded day, and on no other day', async () => {
    const rows = await db<{ day: string; basis: string | null }[]>`
      SELECT day::text AS day, project_basis AS basis FROM unaccounted_usage ORDER BY day`
    const basis = Object.fromEntries(rows.map((r) => [r.day, r.basis]))
    expect(basis[DAY_DISMISSED]).toBe('person-none')
    expect(basis[DAY_UNDECIDED]).toBeNull()
    expect(basis[DAY_TAGGED]).not.toBe('person-none')
  })

  it('and a dismissal-only decision row is still a legal row under the new rule', async () => {
    const [r] = await db<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM session_assignment WHERE dismissed_at IS NOT NULL AND NOT no_project`
    expect(Number(r!.n)).toBe(2)
  })
})
