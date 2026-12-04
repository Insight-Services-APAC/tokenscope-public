// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const FIRST = '0180_person_facts.sql'
const D1 = '2026-10-05'
const D2 = '2026-10-06'

type Sql = ReturnType<typeof postgres>

let anchor: TestDb
let db: Sql
let dbName = ''

interface Figures {
  estate: number
  unitBurn: number
  untagged: number
  rollup: number
}

const ids = {
  region: '',
  root: '',
  unit: '',
  project: '',
  user: '',
  providerOnly: '',
  actedAs: '',
  persona: '',
  standIn: '',
}

async function one<T extends Record<string, unknown>>(rows: Promise<T[]> | PromiseLike<T[]>): Promise<T> {
  const [row] = await rows
  if (!row) throw new Error('expected a row')
  return row
}

async function figures(): Promise<Figures> {
  const row = await one(
    db<{ estate: string; unit_burn: string; untagged: string; rollup: string }[]>`
      SELECT (SELECT COALESCE(SUM(cost_usd), 0) FROM v_complete_usage)::text AS estate,
             -- The Business Unit's burn, as the Business Units page reads it.
             (SELECT COALESCE(SUM(cost_usd), 0) FROM v_complete_usage_current
               WHERE cost_owning_unit_id = ${ids.unit}::uuid)::text AS unit_burn,
             -- Money a signed-in person could tag and has not.
             (SELECT COALESCE(SUM(cost_usd), 0) FROM v_complete_usage
               WHERE usage_provenance = 'api-reconciled' AND project_id IS NULL)::text AS untagged,
             (SELECT COALESCE(SUM(cost_usd), 0) FROM usage_rollup_daily)::text AS rollup`,
  )
  return {
    estate: Number(row.estate),
    unitBurn: Number(row.unit_burn),
    untagged: Number(row.untagged),
    rollup: Number(row.rollup),
  }
}

async function seedRollupFromView(): Promise<void> {
  await db.unsafe(`
    TRUNCATE usage_rollup_daily;
    INSERT INTO usage_rollup_daily
      (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
       tool, model, usage_provenance, model_gap_reason, activity, identity_state,
       cost_usd, tokens, record_count)
    SELECT (u.ts_event AT TIME ZONE 'UTC')::date, u.teammate_id, u.region_id, u.org_unit_id,
           u.cost_owning_unit_id, u.project_id, u.tool, u.model, u.usage_provenance,
           u.model_gap_reason, u.activity, NULLIF(u.identity_state, ''),
           COALESCE(SUM(u.cost_usd), 0), COALESCE(SUM(u.tokens), 0), COUNT(*)
      FROM v_complete_usage u
     GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12`)
}

async function person(email: string, oid: string, provisional = false): Promise<string> {
  const row = await one(
    db<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, provisional)
      VALUES (${oid}, ${email}, ${email}, ${ids.region}::uuid, ${ids.unit}::uuid, ${provisional})
      RETURNING id::text AS id`,
  )
  return row.id
}

async function claudeDay(teammateId: string, day: string, usd: number): Promise<void> {
  await db`
    INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${teammateId}::uuid, ${day}::date, 'claude-code', 0, 0, ${usd}, 'anthropic-analytics-api',
            ${ids.region}::uuid, ${ids.unit}::uuid, ${ids.unit}::uuid, 'ingest-snapshot')`
}

async function copilotDay(teammateId: string, day: string, usd: number): Promise<void> {
  await db`
    INSERT INTO reconciliation_record
      (teammate_id, provider, enterprise_ref, period_date, category, scope,
       region_id, org_unit_id, cost_owning_unit_id, actual_usd, otel_attributed_usd, delta_usd,
       spend_class, disposition, status)
    VALUES (${teammateId}::uuid, 'github', 'ent', ${day}::date, 'copilot_interactive', 'teammate',
            ${ids.region}::uuid, ${ids.unit}::uuid, ${ids.unit}::uuid, ${usd}, 0, ${usd},
            'billed', 'untagged', 'proposed')`
}

async function restOfDay(
  teammateId: string,
  day: string,
  tool: string,
  usd: number,
  tag?: { projectId: string; by: string },
): Promise<void> {
  await db`
    INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, project_id, tagged_at, tagged_by)
    VALUES (${teammateId}::uuid, ${ids.region}::uuid, ${ids.unit}::uuid, ${day}::date, ${tool}, ${usd}, 0,
            'api-reconciled', ${tag?.projectId ?? null}::uuid,
            ${tag ? '2026-10-07T09:00:00Z' : null}::timestamptz, ${tag?.by ?? null}::uuid)`
}

async function device(teammateId: string, state: 'confirmed' | 'provisional', claimedEmail: string | null): Promise<string> {
  const instanceId = randomUUID()
  await db`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, ts_start, region_id, org_unit_id,
       attestation_state, identity_state, claimed_email)
    VALUES (${instanceId}::uuid, ${'p-' + teammateId}, ${teammateId}::uuid, 'claude-code',
            '2026-09-02T08:00:00Z', ${ids.region}::uuid, ${ids.unit}::uuid,
            'unassigned', ${state}, ${claimedEmail})`
  return instanceId
}

async function session(
  instanceId: string,
  teammateId: string,
  day: string,
  usd: number,
  opts: { projectId?: string; identityState: 'confirmed' | 'provisional' },
): Promise<void> {
  await db`
    INSERT INTO attribution_record
      (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
       tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis,
       ts_event, claude_session_id, identity_state, billing_lane)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${opts.projectId ?? null}::uuid,
            ${ids.region}::uuid, ${ids.unit}::uuid, ${opts.projectId ? ids.unit : null}::uuid,
            'claude-code', 'claude-sonnet-4-5', 'output', 1000, ${usd}, 'tier-1', 'estimated',
            ${day + 'T10:00:00Z'}::timestamptz, ${randomUUID()}, ${opts.identityState}, 'provider-billed')`
}

async function audit(
  eventType: string,
  actorSystem: string,
  actor: string,
  at: string,
  impersonatorOid: string | null = null,
): Promise<void> {
  await db`
    INSERT INTO audit_event (event_type, actor_teammate_id, actor_system, subject_kind, subject_id, payload, impersonator_oid, ts_recorded)
    VALUES (${eventType}, ${actor}::uuid, ${actorSystem}, 'teammate', ${actor}::uuid, '{}'::jsonb, ${impersonatorOid}, ${at}::timestamptz)`
}

let before: Figures
let after: Figures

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

  ids.region = (await one(db<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('r1', 'Region 1') RETURNING id::text AS id`)).id
  ids.root = (await one(db<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${ids.region}::uuid, 'r1'::ltree, 'default', 'Region 1 (default)', 'bu', true)
    RETURNING id::text AS id`)).id
  ids.unit = (await one(db<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${ids.region}::uuid, ${ids.root}::uuid, 'r1.bu1'::ltree, 'bu1', 'Business Unit 1', 'bu', true)
    RETURNING id::text AS id`)).id
  ids.project = (await one(db<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('P1', 'p1-hash', 'Project 1', 'billable', ${ids.region}::uuid, ${ids.unit}::uuid)
    RETURNING id::text AS id`)).id

  ids.user = await person('user@m.test', 'oid-user')
  await audit('teammate-jit-created', 'oidc-callback', ids.user, '2026-09-01T10:00:00Z')
  const userDevice = await device(ids.user, 'confirmed', null)
  await session(userDevice, ids.user, D1, 6, { projectId: ids.project, identityState: 'confirmed' })
  await claudeDay(ids.user, D1, 10)
  await restOfDay(ids.user, D1, 'claude-code', 4)

  ids.providerOnly = await person('provider-only@m.test', 'bill:provider-only')
  await claudeDay(ids.providerOnly, D1, 7)
  await restOfDay(ids.providerOnly, D1, 'claude-code', 7)
  await copilotDay(ids.providerOnly, D1, 3)
  await restOfDay(ids.providerOnly, D1, 'copilot-cli', 3)
  await claudeDay(ids.providerOnly, D2, 5)
  await restOfDay(ids.providerOnly, D2, 'claude-code', 5, { projectId: ids.project, by: ids.user })

  ids.actedAs = await person('acted-as@m.test', 'oid-acted-as')
  await audit('teammate-role-changed', 'admin-ui', ids.actedAs, '2026-09-03T10:00:00Z', 'oid-some-admin')
  await claudeDay(ids.actedAs, D1, 2)
  await restOfDay(ids.actedAs, D1, 'claude-code', 2)

  ids.persona = await person('persona@m.test', 'oid-persona')
  await audit('dev-login', 'dev-login', ids.persona, '2026-09-04T10:00:00Z')

  ids.standIn = await person('provider-only@m.test', 'provisional:stand-in', true)
  const standInDevice = await device(ids.standIn, 'provisional', 'provider-only@m.test')
  await session(standInDevice, ids.standIn, D1, 4, { identityState: 'provisional' })

  await seedRollupFromView()
  before = await figures()
  const applied = await applyMigrations(db, { from: FIRST })
  expect(applied.slice(0, 3)).toEqual([
    '0180_person_facts.sql',
    '0181_never_signed_in_costs_nothing.sql',
    '0182_usage_rollup_rebuild.sql',
  ])
  after = await figures()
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

describe('the upgrade (0180 to 0182): the back-fill', () => {
  const facts = async (id: string) =>
    one(
      db<{ signed_in_at: string | null; device_confirmed_at: string | null }[]>`
        SELECT to_char(signed_in_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS signed_in_at,
               to_char(device_confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS device_confirmed_at
          FROM teammate WHERE id = ${id}::uuid`,
    )

  it('a person who acted is signed in from their earliest evidence, and has their device', async () => {
    expect(await facts(ids.user)).toEqual({
      signed_in_at: '2026-09-01T10:00:00Z',
      device_confirmed_at: '2026-09-02T08:00:00Z',
    })
  })

  it('a development-mode sign-in counts as signing in', async () => {
    expect(await facts(ids.persona)).toEqual({ signed_in_at: '2026-09-04T10:00:00Z', device_confirmed_at: null })
  })

  it('a person known only from provider reports has neither fact', async () => {
    expect(await facts(ids.providerOnly)).toEqual({ signed_in_at: null, device_confirmed_at: null })
  })

  it('an action taken while someone was acting as the person is not their sign-in', async () => {
    expect(await facts(ids.actedAs)).toEqual({ signed_in_at: null, device_confirmed_at: null })
  })

  it('a stand-in is never a person', async () => {
    expect(await facts(ids.standIn)).toEqual({ signed_in_at: null, device_confirmed_at: null })
  })

  it('in a real database the column has no default: a new row has not signed in', async () => {
    const row = await one(
      db<{ signed_in_at: string | null }[]>`
        INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
        VALUES ('oid-new', 'new@m.test', 'New', ${ids.region}::uuid, ${ids.unit}::uuid)
        RETURNING signed_in_at::text AS signed_in_at`,
    )
    expect(row.signed_in_at).toBeNull()
  })
})

describe('the upgrade (0180 to 0182): the rest-of-day rows', () => {
  const rows = async (id: string) => [
    ...(await db<{ day: string; tool: string; cost: string }[]>`
      SELECT day::text AS day, tool, cost_usd::text AS cost FROM unaccounted_usage
       WHERE teammate_id = ${id}::uuid ORDER BY day, tool`),
  ]

  it('removes the untagged rows of people with neither fact', async () => {
    expect(await rows(ids.actedAs)).toEqual([])
  })

  it('keeps a row somebody decided about', async () => {
    expect(await rows(ids.providerOnly)).toEqual([{ day: D2, tool: 'claude-code', cost: '5.000000' }])
  })

  it('leaves the rows of a person who breaks their usage down', async () => {
    expect(await rows(ids.user)).toEqual([{ day: D1, tool: 'claude-code', cost: '4.000000' }])
  })
})

describe('the upgrade (0180 to 0182): the figures', () => {
  const MOVED = 12

  it('the pre-upgrade state is the one this test means to upgrade', () => {
    expect(before.estate).toBeCloseTo(27, 6)
    expect(before.unitBurn).toBeCloseTo(6, 6)
    expect(before.untagged).toBeCloseTo(16, 6)
    expect(before.rollup).toBeCloseTo(27, 6)
  })

  it('the estate total is equal to the cent', () => {
    expect(after.estate).toBeCloseTo(before.estate, 6)
  })

  it('the unit burn after = the unit burn before + the moved amount', () => {
    expect(after.unitBurn).toBeCloseTo(before.unitBurn + MOVED, 6)
  })

  it('"untagged" falls by the same amount', () => {
    expect(after.untagged).toBeCloseTo(before.untagged - MOVED, 6)
  })

  it('the moved days are provider usage, homed to the person, with the reason they carry no model', async () => {
    const moved = [
      ...(await db<{ tool: string; provenance: string; unit: string | null; reason: string | null; usd: string }[]>`
        SELECT tool, usage_provenance AS provenance, cost_owning_unit_id::text AS unit,
               model_gap_reason AS reason, SUM(cost_usd)::text AS usd
          FROM v_complete_usage
         WHERE teammate_id = ${ids.providerOnly}::uuid AND (ts_event AT TIME ZONE 'UTC')::date = ${D1}::date
         GROUP BY 1, 2, 3, 4 ORDER BY tool`),
    ]
    expect(moved).toEqual([
      { tool: 'claude-code', provenance: 'provider-usage', unit: ids.unit, reason: 'unmodelled-provider-cost', usd: '7.000000' },
      { tool: 'copilot-cli', provenance: 'provider-usage', unit: ids.unit, reason: 'provider-day-grain', usd: '3.000000' },
    ])
  })

  it('a day with a kept row is read from that row, once', async () => {
    const day = [
      ...(await db<{ provenance: string; project: string | null; usd: string }[]>`
        SELECT usage_provenance AS provenance, project_id::text AS project, SUM(cost_usd)::text AS usd
          FROM v_complete_usage
         WHERE teammate_id = ${ids.providerOnly}::uuid AND (ts_event AT TIME ZONE 'UTC')::date = ${D2}::date
         GROUP BY 1, 2`),
    ]
    expect(day).toEqual([{ provenance: 'api-reconciled', project: ids.project, usd: '5.000000' }])
  })

  it("an unconfirmed device's sessions are still not counted beside the provider's day", async () => {
    const row = await one(
      db<{ usd: string }[]>`
        SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage WHERE teammate_id = ${ids.standIn}::uuid`,
    )
    expect(Number(row.usd)).toBe(0)
  })

  it('the rollup is rebuilt and adds up to the view', async () => {
    expect(after.rollup).toBeCloseTo(after.estate, 6)
    const mismatch = [
      ...(await db<{ n: string }[]>`
        SELECT COUNT(*)::text AS n FROM (
          SELECT (ts_event AT TIME ZONE 'UTC')::date AS day, teammate_id, tool, usage_provenance, SUM(cost_usd) AS usd
            FROM v_complete_usage GROUP BY 1, 2, 3, 4
          EXCEPT
          SELECT day, teammate_id, tool, usage_provenance, SUM(cost_usd) FROM usage_rollup_daily GROUP BY 1, 2, 3, 4
        ) d`),
    ]
    expect(Number(mismatch[0]!.n)).toBe(0)
  })
})
