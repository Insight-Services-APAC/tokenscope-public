// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const MIGRATION = '0238_allocation_created_link.sql'
const POOL = '[2026-01-01T00:00:00Z,2099-01-01T00:00:00Z)'

type Sql = ReturnType<typeof postgres>

let anchor: TestDb
let db: Sql
let dbName = ''
let regionId = ''
let unitId = ''

const ids = {
  plain: { project: '', baseline: '', event: '' },
  edited: { project: '', baseline: '', created: '' },
  twins: { project: '', first: '', second: '', e1: '', e2: '' },
  ambiguous: { project: '', first: '', second: '' },
  legacy: { project: '', baseline: '' },
  caps: { project: '', untouched: '', replaced: '', split: '' },
}

async function one<T extends Record<string, unknown>>(rows: PromiseLike<T[]>): Promise<T> {
  const [row] = await rows
  if (!row) throw new Error('expected a row')
  return row
}

async function audit(type: string, kind: string, subject: string, ts: string, payload: object): Promise<string> {
  return (await one(db<{ id: string }[]>`
    INSERT INTO audit_event (event_type, subject_kind, subject_id, payload, ts_recorded)
    VALUES (${type}, ${kind}, ${subject}::uuid, ${db.json(payload as postgres.JSONValue)}, ${ts}::timestamptz) RETURNING id::text AS id`)).id
}

async function project(code: string): Promise<string> {
  return (await one(db<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES (${code}, ${'h-' + code}, ${code}, 'billable', ${regionId}::uuid, ${unitId}::uuid) RETURNING id::text AS id`)).id
}

async function allocation(projectId: string, kind: 'baseline' | 'top-up', usd: number, auditEvent: string): Promise<string> {
  return (await one(db<{ id: string }[]>`
    INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${projectId}::uuid, NULL, ${usd}, ${POOL}::tstzrange, ${kind}, ${auditEvent}::uuid) RETURNING id::text AS id`)).id
}

async function edit(allocationId: string, from: number, to: number, ts: string): Promise<void> {
  const evt = await audit('allocation-updated', 'allocation', allocationId, ts, {
    before: { budget_usd: String(from), effective: POOL },
    after: { budget_usd: String(to), effective: POOL },
  })
  await db`UPDATE allocation SET budget_usd = ${to}, audit_event_id = ${evt}::uuid WHERE id = ${allocationId}::uuid`
}

const topUpAdded = (projectId: string, baselineId: string, usd: number, ts: string) =>
  audit('allocation-topup-added', 'allocation', baselineId, ts, {
    after: { budget_usd: String(usd), effective: POOL, allocation_kind: 'top-up' },
    context: { scope_type: 'project', scope_id: projectId },
  })

const link = (id: string) =>
  one(db<{ created_event_id: string | null; created_at: string }[]>`
    SELECT created_event_id::text AS created_event_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
      FROM allocation WHERE id = ${id}::uuid`)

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
  await applyMigrations(db, { before: MIGRATION })

  regionId = (await one(db<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('mig', 'MIG') RETURNING id::text AS id`)).id
  unitId = (await one(db<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'mig'::ltree, 'default', 'MIG', 'bu', true) RETURNING id::text AS id`)).id

  ids.plain.project = await project('MIG-PLAIN')
  ids.plain.event = await audit('allocation-created', 'project', ids.plain.project, '2026-03-01T08:00:00Z', { budget_usd: 1000, effective: POOL })
  ids.plain.baseline = await allocation(ids.plain.project, 'baseline', 1000, ids.plain.event)

  ids.edited.project = await project('MIG-EDITED')
  ids.edited.created = await audit('allocation-created', 'project', ids.edited.project, '2026-03-01T08:00:00Z', { budget_usd: 1000, effective: POOL })
  ids.edited.baseline = await allocation(ids.edited.project, 'baseline', 1000, ids.edited.created)
  await edit(ids.edited.baseline, 1000, 1400, '2026-08-04T09:00:00Z')

  ids.twins.project = await project('MIG-TWINS')
  const twinBase = await audit('allocation-created', 'project', ids.twins.project, '2026-03-01T08:00:00Z', { budget_usd: 1000, effective: POOL })
  const twinBaseline = await allocation(ids.twins.project, 'baseline', 1000, twinBase)
  ids.twins.e1 = await topUpAdded(ids.twins.project, twinBaseline, 500, '2026-08-06T09:00:00Z')
  ids.twins.e2 = await topUpAdded(ids.twins.project, twinBaseline, 500, '2026-08-07T09:00:00Z')
  ids.twins.first = await allocation(ids.twins.project, 'top-up', 500, ids.twins.e1)
  ids.twins.second = await allocation(ids.twins.project, 'top-up', 500, ids.twins.e2)
  await edit(ids.twins.first, 500, 400, '2026-08-10T09:00:00Z')

  ids.ambiguous.project = await project('MIG-AMBIG')
  const ambBase = await audit('allocation-created', 'project', ids.ambiguous.project, '2026-03-01T08:00:00Z', { budget_usd: 1000, effective: POOL })
  const ambBaseline = await allocation(ids.ambiguous.project, 'baseline', 1000, ambBase)
  const a1 = await topUpAdded(ids.ambiguous.project, ambBaseline, 500, '2026-08-06T09:00:00Z')
  const a2 = await topUpAdded(ids.ambiguous.project, ambBaseline, 500, '2026-08-07T09:00:00Z')
  ids.ambiguous.first = await allocation(ids.ambiguous.project, 'top-up', 500, a1)
  ids.ambiguous.second = await allocation(ids.ambiguous.project, 'top-up', 500, a2)
  await edit(ids.ambiguous.first, 500, 400, '2026-08-10T09:00:00Z')
  await edit(ids.ambiguous.second, 500, 300, '2026-08-11T09:00:00Z')

  ids.legacy.project = await project('MIG-LEGACY')
  const lone = await audit('teammate-jit-created', 'project', ids.legacy.project, '2026-03-01T08:00:00Z', {})
  ids.legacy.baseline = await allocation(ids.legacy.project, 'baseline', 900, lone)
  await edit(ids.legacy.baseline, 900, 950, '2026-05-02T09:00:00Z')

  ids.caps.project = await project('MIG-CAPS')
  const capBase = await audit('allocation-created', 'project', ids.caps.project, '2026-03-01T08:00:00Z', { budget_usd: 1000, effective: POOL })
  const pool = await allocation(ids.caps.project, 'baseline', 1000, capBase)
  const split = await audit('allocation-split-set', 'allocation', pool, '2026-04-01T08:00:00Z', {})
  const capRow = async (n: number): Promise<string> => {
    const tm = (await one(db<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      VALUES (${'oid-cap-' + n}, ${`cap${n}@m.test`}, ${'Cap ' + n}, ${regionId}::uuid, ${unitId}::uuid) RETURNING id::text AS id`)).id
    return (await one(db<{ id: string }[]>`
      INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${ids.caps.project}::uuid, ${tm}::uuid, 100, ${POOL}::tstzrange, 'baseline', ${split}::uuid) RETURNING id::text AS id`)).id
  }
  ids.caps.untouched = await capRow(1)
  ids.caps.replaced = await capRow(2)
  ids.caps.split = split
  const poolEdit = await audit('allocation-updated', 'allocation', pool, '2026-08-04T09:00:00Z', {
    before: { budget_usd: '1000', effective: POOL },
    after: { budget_usd: '1400', effective: POOL },
  })
  await db`UPDATE allocation SET audit_event_id = ${poolEdit}::uuid WHERE id = ${ids.caps.replaced}::uuid`

  await applyMigrations(db, { from: MIGRATION })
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

describe('0238 backfill of allocation.created_event_id and created_at', () => {
  it('reads fixture payloads that are JSON objects, so a NULL link below is the backfill choosing it', async () => {
    const rows = await db<{ kind: string }[]>`SELECT DISTINCT jsonb_typeof(payload) AS kind FROM audit_event`
    expect(rows.map((r) => r.kind)).toEqual(['object'])
  })

  it('links a row that was never edited to its own event, at that event instant', async () => {
    expect(await link(ids.plain.baseline)).toEqual({ created_event_id: ids.plain.event, created_at: '2026-03-01T08:00:00Z' })
  })

  it('links an edited baseline to the one creating event whose state its first update started from', async () => {
    expect(await link(ids.edited.baseline)).toEqual({ created_event_id: ids.edited.created, created_at: '2026-03-01T08:00:00Z' })
  })

  it('gives identical twin top-ups one event each: the unedited twin keeps its own, the edited one gets the other', async () => {
    expect(await link(ids.twins.second)).toEqual({ created_event_id: ids.twins.e2, created_at: '2026-08-07T09:00:00Z' })
    expect(await link(ids.twins.first)).toEqual({ created_event_id: ids.twins.e1, created_at: '2026-08-06T09:00:00Z' })
  })

  it('leaves the link NULL when two edited rows match the same events, with created_at at the range start', async () => {
    for (const id of [ids.ambiguous.first, ids.ambiguous.second]) {
      expect(await link(id)).toEqual({ created_event_id: null, created_at: '2026-01-01T00:00:00Z' })
    }
  })

  it('leaves the link NULL for an edited row with no creating event, never later than its first update', async () => {
    expect(await link(ids.legacy.baseline)).toEqual({ created_event_id: null, created_at: '2026-01-01T00:00:00Z' })
  })

  it('links a per-developer cap to its split event, but not once a pool edit has replaced that link', async () => {
    expect(await link(ids.caps.untouched)).toEqual({ created_event_id: ids.caps.split, created_at: '2026-04-01T08:00:00Z' })
    expect(await link(ids.caps.replaced)).toEqual({ created_event_id: null, created_at: '2026-01-01T00:00:00Z' })
  })

  it('changes nothing when the migration runs again', async () => {
    const before = await db`SELECT id::text, created_event_id::text, created_at FROM allocation ORDER BY id`
    await applyMigrations(db, { from: MIGRATION })
    const after = await db`SELECT id::text, created_event_id::text, created_at FROM allocation ORDER BY id`
    expect(after).toEqual(before)
  })
})
