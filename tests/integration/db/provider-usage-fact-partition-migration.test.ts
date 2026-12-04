// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const FIRST = '0189_provider_usage_fact_partition.sql'
const NEXT_VIEW_CHANGE = '0200_count_everyone_views.sql'

type Sql = ReturnType<typeof postgres>

let anchor: TestDb
let db: Sql
let dbName = ''
const ids = { region: '', unit: '', person: '' }

type Snapshot = Record<string, string[]>
let before: Snapshot
let after: Snapshot
let metaBefore: Record<string, unknown>
let metaAfter: Record<string, unknown>

const RELATIONS = [
  'provider_usage_fact',
  'v_provider_usage_fact_current',
  'v_complete_usage',
  'v_complete_usage_current',
  'v_usage_month_floor',
] as const

async function one<T extends Record<string, unknown>>(rows: Promise<T[]> | PromiseLike<T[]>): Promise<T> {
  const [row] = await rows
  if (!row) throw new Error('expected a row')
  return row
}

async function snapshot(): Promise<Snapshot> {
  const out: Snapshot = {}
  for (const rel of RELATIONS) {
    const rows = await db.unsafe<{ j: string }[]>(`SELECT to_jsonb(x)::text AS j FROM ${rel} x ORDER BY 1`)
    out[rel] = rows.map((r) => r.j)
  }
  return out
}

async function meta(): Promise<Record<string, unknown>> {
  const indexes = await db<{ name: string; def: string }[]>`
    SELECT c.relname AS name, pg_get_indexdef(c.oid) AS def FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'provider_usage_fact'::regclass ORDER BY 1`
  const constraints = await db<{ name: string; def: string }[]>`
    SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
     WHERE conrelid = 'provider_usage_fact'::regclass ORDER BY 1`
  const views = await db<{ name: string; def: string; options: string[] | null; comment: string | null; acl: string | null }[]>`
    SELECT relname AS name, pg_get_viewdef(oid) AS def, reloptions AS options,
           obj_description(oid, 'pg_class') AS comment, relacl::text AS acl
      FROM pg_class WHERE relkind = 'v' AND relname IN
        ('v_complete_usage', 'v_complete_usage_current', 'v_provider_usage_fact_current', 'v_usage_month_floor')
     ORDER BY 1`
  const columns = await db<{ name: string; comment: string | null; acl: string | null }[]>`
    SELECT attname AS name, col_description(attrelid, attnum) AS comment, attacl::text AS acl FROM pg_attribute
     WHERE attrelid = 'provider_usage_fact'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`
  const table = await one(db<{ comment: string | null; acl: string | null }[]>`
    SELECT obj_description('provider_usage_fact'::regclass, 'pg_class') AS comment, relacl::text AS acl
      FROM pg_class WHERE oid = 'provider_usage_fact'::regclass`)
  return {
    indexes: Object.fromEntries(indexes.map((i) => [i.name, i.def.replace(' ON ONLY ', ' ON ')])),
    constraints: Object.fromEntries(constraints.map((c) => [c.name, c.def])),
    views,
    columns,
    table,
  }
}

async function fact(opts: {
  teammate: string | null
  actor?: string
  day: string
  provider?: 'anthropic' | 'github'
  tool?: string
  model?: string | null
  costType?: string | null
  usd?: number | null
  tokens?: number | null
}): Promise<void> {
  const tokens = opts.costType ? null : (opts.tokens ?? 1000)
  await db`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
       input_tokens, output_tokens, region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('test-0189', ${opts.provider ?? 'anthropic'}, ${opts.teammate}::uuid, ${opts.actor ?? null},
            ${opts.day}::date, ${opts.tool ?? 'claude-code'}, ${opts.model === undefined ? 'claude-sonnet-4-6' : opts.model},
            ${opts.costType ?? null}, ${opts.costType ? (opts.usd ?? 1) : null},
            ${tokens}, ${tokens === null ? null : tokens / 2},
            ${ids.region}::uuid, ${ids.unit}::uuid, ${ids.unit}::uuid)`
}

async function claudeDay(day: string, usd: number): Promise<void> {
  await db`
    INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${ids.person}::uuid, ${day}::date, 'claude-code', 0, 0, ${usd}, 'anthropic-analytics-api',
            ${ids.region}::uuid, ${ids.unit}::uuid, ${ids.unit}::uuid, 'ingest-snapshot')`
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

  ids.region = (await one(db<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('p1', 'Region P') RETURNING id::text AS id`)).id
  ids.unit = (await one(db<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${ids.region}::uuid, 'p1'::ltree, 'default', 'Region P (default)', 'bu', true)
    RETURNING id::text AS id`)).id
  ids.person = (await one(db<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-p', 'p@p.test', 'P', ${ids.region}::uuid, ${ids.unit}::uuid)
    RETURNING id::text AS id`)).id

  await fact({ teammate: ids.person, day: '2025-03-10' })
  await claudeDay('2025-03-10', 3)
  await fact({ teammate: ids.person, day: '2026-07-03' })
  await fact({ teammate: ids.person, day: '2026-07-03', model: 'claude-opus-5', tokens: 400 })
  await fact({ teammate: ids.person, day: '2026-07-03', costType: 'tokens', usd: 12.5 })
  await fact({ teammate: null, actor: 'Somebody@Ext.test', day: '2026-07-04' })
  await claudeDay('2026-07-03', 12.5)
  await fact({ teammate: ids.person, day: '2026-06-30' })
  await fact({ teammate: ids.person, day: '2026-08-01', provider: 'github', tool: 'copilot-cli', model: null, costType: 'premium', usd: 4 })
  await fact({ teammate: ids.person, day: '2099-01-15' })

  before = await snapshot()
  metaBefore = await meta()
  const applied = await applyMigrations(db, { from: FIRST, before: NEXT_VIEW_CHANGE })
  expect(applied[0]).toBe(FIRST)
  after = await snapshot()
  metaAfter = await meta()
  await applyMigrations(db, { from: NEXT_VIEW_CHANGE })
}, 240_000)

afterAll(async () => {
  await db?.end({ timeout: 5 })
  const admin = postgres(anchor.url, { max: 1 })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  await stopTestDb(anchor)
})

describe('0189: provider_usage_fact partitioned by month', () => {
  it('every row of the table and of the four views that read it is unchanged', () => {
    for (const rel of RELATIONS) {
      expect(after[rel], rel).toEqual(before[rel])
    }
    expect(before.provider_usage_fact).toHaveLength(8)
    expect(before.v_complete_usage!.length).toBeGreaterThan(0)
  })

  it('the table is partitioned by range on date, from the earliest month held through 2027, with a default', async () => {
    const kind = await one(db<{ relkind: string }[]>`
      SELECT relkind::text AS relkind FROM pg_class WHERE relname = 'provider_usage_fact'`)
    expect(kind.relkind).toBe('p')
    const parts = await db<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'provider_usage_fact'::regclass ORDER BY 1`
    const names = parts.map((p) => p.name)
    expect(names).toContain('provider_usage_fact_2025_03')
    expect(names).toContain('provider_usage_fact_2027_12')
    expect(names).toContain('provider_usage_fact_default')
    expect(names).not.toContain('provider_usage_fact_2028_01')
    const inDefault = await one(db<{ n: string }[]>`SELECT count(*)::text AS n FROM provider_usage_fact_default`)
    expect(Number(inDefault.n)).toBe(1)
  })

  it('keeps every index, check, foreign key, comment, privilege and view definition; only the key gains date', () => {
    const idxB = metaBefore.indexes as Record<string, string>
    const idxA = metaAfter.indexes as Record<string, string>
    const conB = metaBefore.constraints as Record<string, string>
    const conA = metaAfter.constraints as Record<string, string>
    expect(conB.provider_usage_fact_pkey).toBe('PRIMARY KEY (id)')
    expect(conA.provider_usage_fact_pkey).toBe('PRIMARY KEY (id, date)')
    const withoutPk = (o: Record<string, string>) =>
      Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'provider_usage_fact_pkey'))
    expect(withoutPk(idxA)).toEqual(withoutPk(idxB))
    expect(withoutPk(conA)).toEqual(withoutPk(conB))
    expect(Object.keys(withoutPk(conB))).toHaveLength(12)
    expect(Object.keys(withoutPk(idxB))).toHaveLength(8)
    expect(metaAfter.views).toEqual(metaBefore.views)
    expect(metaBefore.views as unknown[]).toHaveLength(4)
    expect(metaAfter.columns).toEqual(metaBefore.columns)
    expect(metaAfter.table).toEqual(metaBefore.table)
    expect((metaBefore.table as { comment: string | null }).comment).toBeTruthy()
  })

  it('the upsert arbiter (the grain expression index) still works across partitions', async () => {
    const upsert = (tokens: number) => db`
      INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, input_tokens, output_tokens)
      VALUES ('test-0189', 'anthropic', ${ids.person}::uuid, '2026-07-03'::date, 'claude-code', 'claude-sonnet-4-6', ${tokens}, 1)
      ON CONFLICT (source, COALESCE(teammate_id::text, 'actor:' || lower(actor_ref)),
                   date, tool, COALESCE(model, ''), COALESCE(cost_type, ''), COALESCE(context_window, ''))
      DO UPDATE SET input_tokens = EXCLUDED.input_tokens`
    await upsert(777)
    const rows = await db<{ n: string; t: string }[]>`
      SELECT count(*)::text AS n, max(input_tokens)::text AS t FROM provider_usage_fact
       WHERE source = 'test-0189' AND teammate_id = ${ids.person}::uuid AND date = '2026-07-03'
         AND model = 'claude-sonnet-4-6' AND cost_type IS NULL`
    expect(rows[0]).toEqual({ n: '1', t: '777' })
  })

  it("a month's read touches only that month's partition", async () => {
    const plan = await db.unsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN SELECT count(*) FROM provider_usage_fact WHERE date >= '2026-07-01' AND date < '2026-08-01'`,
    )
    const text = plan.map((r) => r['QUERY PLAN']).join('\n')
    expect(text).toContain('provider_usage_fact_2026_07')
    expect(text).not.toContain('provider_usage_fact_2026_06')
    expect(text).not.toContain('provider_usage_fact_default')
  })
})

describe('0190: ensure_monthly_partitions', () => {
  it('reports both tables; a second call makes nothing; the DEFAULT rows are counted', async () => {
    type Row = { table_name: string; created: number; failed: number; default_rows: string | null; last_error: string | null }
    const first = await db<Row[]>`
      SELECT table_name, created, failed, default_rows::text AS default_rows, last_error FROM ensure_monthly_partitions(3)`
    for (const r of first) expect(r, r.table_name).toMatchObject({ failed: 0, last_error: null })
    const second = await db<Row[]>`
      SELECT table_name, created, failed, default_rows::text AS default_rows, last_error FROM ensure_monthly_partitions(3)`
    const byTable = Object.fromEntries(second.map((r) => [r.table_name, r]))
    expect(Object.keys(byTable).sort()).toEqual(['attribution_record', 'm365_person_day', 'provider_usage_fact'])
    for (const r of second) expect(r, r.table_name).toMatchObject({ created: 0, failed: 0, last_error: null })
    expect(byTable.provider_usage_fact!.default_rows).toBe('1')
    expect(byTable.attribution_record!.default_rows).toBe('0')
  })

  it('creates a missing month, with the right bounds, for both key types', async () => {
    const next = await one(db<{ ym: string; first: string }[]>`
      SELECT to_char(m, 'YYYY_MM') AS ym, m::text AS first
        FROM (SELECT (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month')::date AS m) x`)
    await db.unsafe(`DROP TABLE provider_usage_fact_${next.ym}`)
    await db.unsafe(`DROP TABLE attribution_record_${next.ym}`)
    await db.unsafe(`DROP TABLE m365_person_day_${next.ym}`)
    const rows = await db<{ table_name: string; created: number; failed: number }[]>`
      SELECT table_name, created, failed FROM ensure_monthly_partitions(3)`
    for (const r of rows) expect(r, r.table_name).toMatchObject({ created: 1, failed: 0 })
    const bounds = await db<{ name: string; bound: string }[]>`
      SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound FROM pg_class c
       WHERE c.relname IN (${'provider_usage_fact_' + next.ym}, ${'attribution_record_' + next.ym}) ORDER BY 1`
    expect(bounds).toHaveLength(2)
    expect(bounds[0]!.bound).toContain(`'${next.first} 00:00:00+00'`)
    expect(bounds[1]!.bound).toContain(`'${next.first}'`)
  })

  it('a month whose rows already sit in the DEFAULT partition is reported, with the reason, not raised', async () => {
    const later = await one(db<{ ym: string; first: string }[]>`
      SELECT to_char(m, 'YYYY_MM') AS ym, m::text AS first
        FROM (SELECT (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '2 month')::date AS m) x`)
    await db.unsafe(`DROP TABLE provider_usage_fact_${later.ym}`)
    await db`
      INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, input_tokens, output_tokens)
      VALUES ('test-0189-default', 'anthropic', ${ids.person}::uuid, ${later.first}::date, 'claude-code', 'm', 1, 1)`
    const rows = await db<{ table_name: string; created: number; failed: number; last_error: string | null }[]>`
      SELECT table_name, created, failed, last_error FROM ensure_monthly_partitions(3)`
    const pf = rows.find((r) => r.table_name === 'provider_usage_fact')!
    expect(pf.failed).toBe(1)
    expect(pf.last_error).toContain(`provider_usage_fact_${later.ym}`)
    await db`DELETE FROM provider_usage_fact WHERE source = 'test-0189-default'`
    const again = await db<{ table_name: string; created: number; failed: number }[]>`
      SELECT table_name, created, failed FROM ensure_monthly_partitions(3)`
    expect(again.find((r) => r.table_name === 'provider_usage_fact')).toMatchObject({ created: 1, failed: 0 })
  })

  it("the worker's step carries the figures, and the daily ANALYZE runs", async () => {
    const { drizzle } = await import('drizzle-orm/postgres-js')
    const { ensurePartitionsAhead } = await import('../../../server/workers/usage-rollup')
    const partitions = await ensurePartitionsAhead(drizzle(db) as never)
    expect(partitions.map((p) => p.table).sort()).toEqual(['attribution_record', 'm365_person_day', 'provider_usage_fact'])
    for (const p of partitions) expect(p).toMatchObject({ failed: 0, lastError: null })
    await db`SELECT analyze_partitioned_lanes()`
  })

  it('refuses a months_ahead outside 1 to 12', async () => {
    await expect(db`SELECT * FROM ensure_monthly_partitions(0)`).rejects.toThrow(/1 to 12/)
  })
})
