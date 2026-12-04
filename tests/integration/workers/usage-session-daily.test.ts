// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runUsageRollup } from '../../../server/workers/usage-rollup'

let t: TestDb
let regionId = ''
let unitId = ''
let tmA = ''
let tmB = ''
let instA = ''
let instB = ''
let projectId = ''

let tick = 0

interface Row {
  teammate: string
  instance: string
  conv: string | null
  tool?: string
  at: string
  usd: number
  tokens: number
  tokenType?: string
  project?: string | null
  basis?: string | null
  activity?: string | null
  model?: string
}

const insertRow = async (r: Row): Promise<void> => {
  tick += 1
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, project_basis, activity)
    VALUES (${r.instance}::uuid, ${r.teammate}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            ${r.project ?? null}::uuid, ${r.tool ?? 'claude-code'}, ${r.model ?? 'claude-sonnet-4-6'},
            ${r.tokenType ?? 'input'}, ${r.tokens}, ${r.usd}, 'tier-1', 'estimated',
            (${r.at}::timestamp AT TIME ZONE 'UTC') + make_interval(secs => ${tick}), ${r.conv},
            ${r.basis ?? null}, ${r.activity ?? null})`
}

const runToComplete = async () => {
  for (let i = 0; i < 20; i++) {
    const r = await runUsageRollup(t.db)
    if (r.backfillComplete) return r
  }
  throw new Error('backfill did not complete in 20 runs')
}

const footing = async () => {
  const [row] = await t.client<
    { a_n: number; a_usd: string; a_tok: string; a_rec: string; s_n: number; s_usd: string; s_tok: string; s_rec: string }[]
  >`
    SELECT
      (SELECT COUNT(*)::int FROM attribution_record) AS a_n,
      (SELECT COALESCE(SUM(cost_usd), 0)::text FROM attribution_record) AS a_usd,
      (SELECT COALESCE(SUM(tokens), 0)::text FROM attribution_record) AS a_tok,
      (SELECT COUNT(*)::text FROM attribution_record) AS a_rec,
      (SELECT COALESCE(SUM(record_count), 0)::int FROM usage_session_daily) AS s_n,
      (SELECT COALESCE(SUM(cost_usd), 0)::text FROM usage_session_daily) AS s_usd,
      (SELECT COALESCE(SUM(tokens), 0)::text FROM usage_session_daily) AS s_tok,
      (SELECT COALESCE(SUM(record_count), 0)::text FROM usage_session_daily) AS s_rec`
  return row!
}

const grainDiff = async (): Promise<number> => {
  const [row] = await t.client<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM (
      (SELECT ar.teammate_id, COALESCE(ar.claude_session_id, ar.instance_id::text) AS session_key,
              (ar.ts_event AT TIME ZONE 'UTC')::date AS day, ar.tool, ar.project_id,
              NULLIF(ar.project_basis, '') AS project_basis, NULLIF(ar.activity, '') AS activity,
              COALESCE(SUM(ar.cost_usd), 0)::numeric(14, 6) AS cost_usd,
              COALESCE(SUM(ar.tokens), 0)::bigint AS tokens,
              COUNT(*)::int AS record_count,
              MIN(ar.ts_event) AS first_event, MAX(ar.ts_event) AS last_event,
              MAX(ar.instance_id::text) AS instance_id
         FROM attribution_record ar
        GROUP BY 1, 2, 3, 4, 5, 6, 7
       EXCEPT ALL
       SELECT teammate_id, session_key, day, tool, project_id, project_basis, activity,
              cost_usd, tokens, record_count, first_event, last_event, instance_id
         FROM usage_session_daily)
      UNION ALL
      (SELECT teammate_id, session_key, day, tool, project_id, project_basis, activity,
              cost_usd, tokens, record_count, first_event, last_event, instance_id
         FROM usage_session_daily
       EXCEPT ALL
       SELECT ar.teammate_id, COALESCE(ar.claude_session_id, ar.instance_id::text),
              (ar.ts_event AT TIME ZONE 'UTC')::date, ar.tool, ar.project_id,
              NULLIF(ar.project_basis, ''), NULLIF(ar.activity, ''),
              COALESCE(SUM(ar.cost_usd), 0)::numeric(14, 6),
              COALESCE(SUM(ar.tokens), 0)::bigint,
              COUNT(*)::int,
              MIN(ar.ts_event), MAX(ar.ts_event), MAX(ar.instance_id::text)
         FROM attribution_record ar
        GROUP BY 1, 2, 3, 4, 5, 6, 7)
    ) d`
  return row!.n
}

const expectFoots = async (): Promise<void> => {
  const f = await footing()
  expect(f.s_usd).toBe(f.a_usd)
  expect(f.s_tok).toBe(f.a_tok)
  expect(f.s_n).toBe(f.a_n)
  expect(await grainDiff()).toBe(0)
}

interface SessionRow {
  day: string
  tool: string
  project_id: string | null
  project_basis: string | null
  usd: string
  tokens: string
  n: number
  first_event: string
  last_event: string
}

const cellsOf = async (teammate: string, conv: string): Promise<SessionRow[]> =>
  t.client<SessionRow[]>`
    SELECT day::text AS day, tool, project_id::text AS project_id, project_basis,
           cost_usd::text AS usd, tokens::text AS tokens, record_count AS n,
           to_char(first_event AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS first_event,
           to_char(last_event AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS last_event
      FROM usage_session_daily
     WHERE teammate_id = ${teammate}::uuid AND session_key = ${conv}
     ORDER BY day, tool, project_id NULLS FIRST, project_basis NULLS FIRST`

const versions = async (): Promise<string[]> => {
  const rows = await t.client<{ v: string }[]>`SELECT ctid::text || ':' || xmin::text AS v FROM usage_session_daily ORDER BY 1`
  return rows.map((r) => r.v)
}

const sliceStamp = async (day: string, tool: string): Promise<string | null> => {
  const [row] = await t.client<{ at: string }[]>`
    SELECT rebuilt_at::text AS at FROM usage_rollup_slice WHERE day = ${day}::date AND tool = ${tool}`
  return row?.at ?? null
}

beforeAll(async () => {
  t = await startTestDb()
  const c = t.client

  await c`INSERT INTO region (code, display_name) VALUES ('usd', 'Session Daily Region')`
  ;[{ id: regionId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='usd'`
  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'usd'::ltree, 'usd-cc', 'USD CC', 'practice', true)`
  ;[{ id: unitId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='usd-cc'`

  const mkTeammate = async (email: string) => {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${regionId}::uuid, ${unitId}::uuid)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  tmA = await mkTeammate('a@usd.test')
  tmB = await mkTeammate('b@usd.test')

  const mkInstance = async (teammate: string, email: string) => {
    const id = randomUUID()
    await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, cost_owning_unit_id, project_code_hash, raw_project_code)
      VALUES (${id}::uuid, ${'oid-' + email}, ${teammate}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'h', 'P')`
    return id
  }
  instA = await mkInstance(tmA, 'a@usd.test')
  instB = await mkInstance(tmB, 'b@usd.test')

  const [p] = await c<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('USD-768', 'h-usd-768', 'USD 768', 'internal', ${regionId}::uuid, ${unitId}::uuid)
    RETURNING id::text AS id`
  projectId = p!.id

  const a = { teammate: tmA, instance: instA }
  const b = { teammate: tmB, instance: instB }

  await insertRow({ ...a, conv: 'conv-span', at: '2026-09-06 22:59:00', usd: 1.25, tokens: 100, tokenType: 'input' })
  await insertRow({ ...a, conv: 'conv-span', at: '2026-09-06 23:30:00', usd: 2.5, tokens: 200, tokenType: 'output' })
  await insertRow({ ...a, conv: 'conv-span', at: '2026-09-06 23:59:30', usd: 0.125, tokens: 50, tokenType: 'cache_read' })
  await insertRow({ ...a, conv: 'conv-span', at: '2026-09-07 00:00:30', usd: 0.0625, tokens: 25, tokenType: 'cache_write' })
  await insertRow({ ...a, conv: 'conv-span', at: '2026-09-07 00:59:00', usd: 3, tokens: 300, tokenType: 'input' })

  await insertRow({ ...a, conv: 'conv-part', at: '2026-09-06 10:00:00', usd: 4, tokens: 400, project: projectId, basis: 'session-fallback', activity: 'coding' })
  await insertRow({ ...a, conv: 'conv-part', at: '2026-09-06 10:05:00', usd: 5, tokens: 500, project: projectId, basis: 'session-fallback', activity: 'coding' })
  await insertRow({ ...a, conv: 'conv-part', at: '2026-09-06 11:00:00', usd: 6, tokens: 600 })
  await insertRow({ ...a, conv: 'conv-part', at: '2026-09-06 11:05:00', usd: 7, tokens: 700 })
  await insertRow({ ...a, conv: 'conv-part', at: '2026-09-06 12:00:00', usd: 8, tokens: 800, basis: 'person-none' })
  await insertRow({ ...a, conv: 'conv-part', at: '2026-09-06 13:00:00', usd: 9, tokens: 900, activity: '', model: 'claude-opus-4-6' })

  await insertRow({ ...a, conv: 'conv-tools', tool: 'claude-code', at: '2026-09-08 09:00:00', usd: 10, tokens: 1000 })
  await insertRow({ ...a, conv: 'conv-tools', tool: 'copilot-cli', at: '2026-09-08 09:10:00', usd: 11, tokens: 1100 })

  await insertRow({ ...b, conv: null, at: '2026-09-06 08:00:00', usd: 12, tokens: 1200 })
  await insertRow({ ...b, conv: null, at: '2026-09-06 08:30:00', usd: 13, tokens: 1300 })

  await insertRow({ ...b, conv: 'conv-retag', at: '2026-09-09 10:00:00', usd: 14, tokens: 1400 })
  await insertRow({ ...b, conv: 'conv-retag', at: '2026-09-09 10:10:00', usd: 15, tokens: 1500 })
  await insertRow({ ...b, conv: 'conv-gone', at: '2026-09-10 10:00:00', usd: 16, tokens: 1600 })
  await insertRow({ ...b, conv: 'conv-gone', at: '2026-09-10 10:10:00', usd: 17, tokens: 1700 })
  await insertRow({ ...a, conv: 'conv-person-gone', at: '2026-09-11 10:00:00', usd: 18, tokens: 1800 })
  await insertRow({ ...a, conv: 'conv-person-queue', at: '2026-09-12 10:00:00', usd: 19, tokens: 1900 })
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('usage_session_daily', () => {
  it('after the backfill build, foots against the ledger cell by cell, both directions', async () => {
    const r = await runToComplete()
    expect(r.mode).toBe('backfill')
    await expectFoots()
    const f = await footing()
    expect(Number(f.s_n)).toBeGreaterThan(0)
  })

  it('holds the cases it exists for', async () => {
    const span = await cellsOf(tmA, 'conv-span')
    expect(span).toHaveLength(2)
    expect(span[0]).toMatchObject({ day: '2026-09-06', n: 3, tokens: '350', first_event: expect.stringContaining('2026-09-06 22:59') })
    expect(Number(span[0]!.usd)).toBe(3.875)
    expect(span[1]).toMatchObject({ day: '2026-09-07', n: 2, tokens: '325' })
    expect(Number(span[1]!.usd)).toBe(3.0625)
    expect(span[1]!.last_event).toContain('2026-09-07 00:59')

    const part = await cellsOf(tmA, 'conv-part')
    expect(part).toHaveLength(3)
    const tagged = part.find((p) => p.project_id === projectId)!
    expect(Number(tagged.usd)).toBe(9)
    expect(tagged.n).toBe(2)
    const none = part.find((p) => p.project_id === null && p.project_basis === 'person-none')!
    expect(Number(none.usd)).toBe(8)
    const open = part.find((p) => p.project_id === null && p.project_basis === null)!
    expect(Number(open.usd)).toBe(22)
    expect(open.n).toBe(3)

    const tools = await cellsOf(tmA, 'conv-tools')
    expect(tools.map((x) => x.tool)).toEqual(['claude-code', 'copilot-cli'])

    const legacy = await cellsOf(tmB, instB)
    expect(legacy).toHaveLength(1)
    expect(legacy[0]!.n).toBe(2)
    const [inst] = await t.client<{ instance_id: string }[]>`
      SELECT instance_id FROM usage_session_daily WHERE teammate_id = ${tmB}::uuid AND session_key = ${instB}`
    expect(inst!.instance_id).toBe(instB)
  })

  it('the slice is stamped by the statement that restated the sessions', async () => {
    expect(await sliceStamp('2026-09-06', '')).not.toBeNull()
  })

  it('a run with nothing new rewrites no session row', async () => {
    const before = await versions()
    expect(before.length).toBeGreaterThan(0)
    await runUsageRollup(t.db)
    await runUsageRollup(t.db)
    expect(await versions()).toEqual(before)
    await expectFoots()
  })

  it('a late write to an old day lands in the same slice restate', async () => {
    await insertRow({ teammate: tmA, instance: instA, conv: 'conv-span', at: '2026-09-07 00:30:00', usd: 20, tokens: 2000 })
    const r = await runUsageRollup(t.db)
    expect(r.mode).toBe('incremental')
    await expectFoots()
    const span = await cellsOf(tmA, 'conv-span')
    expect(Number(span[1]!.usd)).toBe(23.0625)
    expect(span[1]!.n).toBe(3)
  })

  it('a session re-tagged after the build: the table follows', async () => {
    const before = await cellsOf(tmB, 'conv-retag')
    expect(before).toHaveLength(1)
    expect(before[0]!.project_id).toBeNull()
    await t.client`UPDATE attribution_record
        SET project_id = ${projectId}::uuid, project_basis = 'session-fallback', activity = 'review', ts_recorded = now()
      WHERE teammate_id = ${tmB}::uuid AND claude_session_id = 'conv-retag'`
    await runUsageRollup(t.db)
    const after = await cellsOf(tmB, 'conv-retag')
    expect(after).toHaveLength(1)
    expect(after[0]!.project_id).toBe(projectId)
    expect(after[0]!.project_basis).toBe('session-fallback')
    expect(Number(after[0]!.usd)).toBe(29)
    await expectFoots()
    await t.client`UPDATE attribution_record
        SET project_id = NULL, project_basis = NULL, activity = NULL, ts_recorded = now()
      WHERE teammate_id = ${tmB}::uuid AND claude_session_id = 'conv-retag'`
    await runUsageRollup(t.db)
    expect(await cellsOf(tmB, 'conv-retag')).toHaveLength(1)
    await expectFoots()
  })

  it('rows deleted from the ledger (a re-pull) leave the table when everyone is rebuilt for the range', async () => {
    expect(await cellsOf(tmB, 'conv-gone')).toHaveLength(1)
    await t.client`DELETE FROM attribution_record WHERE teammate_id = ${tmB}::uuid AND claude_session_id = 'conv-gone'`
    await t.client`SELECT request_rollup_rebuild('t768:everyone', NULL::uuid[], '2026-09-10'::date, '2026-09-10'::date, NULL, 'test')`
    await runUsageRollup(t.db)
    expect(await cellsOf(tmB, 'conv-gone')).toHaveLength(0)
    await expectFoots()
  })

  it('rows deleted from the ledger leave the table when a few people are rebuilt for the range', async () => {
    expect(await cellsOf(tmA, 'conv-person-gone')).toHaveLength(1)
    await t.client`DELETE FROM attribution_record WHERE teammate_id = ${tmA}::uuid AND claude_session_id = 'conv-person-gone'`
    await t.client`SELECT request_rollup_rebuild('t768:people', ARRAY[${tmA}::uuid], '2026-09-11'::date, '2026-09-11'::date, NULL, 'test')`
    await runUsageRollup(t.db)
    expect(await cellsOf(tmA, 'conv-person-gone')).toHaveLength(0)
    await expectFoots()
  })

  it('the refresh queue restates one person\'s whole history, sessions included', async () => {
    expect(await cellsOf(tmA, 'conv-person-queue')).toHaveLength(1)
    await t.client`DELETE FROM attribution_record WHERE teammate_id = ${tmA}::uuid AND claude_session_id = 'conv-person-queue'`
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id, requested_at) VALUES (${tmA}::uuid, statement_timestamp())`
    const r = await runUsageRollup(t.db)
    expect(r.refreshedTeammates).toBe(1)
    expect(await cellsOf(tmA, 'conv-person-queue')).toHaveLength(0)
    await expectFoots()
  })

  it('a session of a stale slice is not claimed by a stamp it does not back', async () => {
    await insertRow({ teammate: tmB, instance: instB, conv: 'conv-stamp', at: '2026-09-13 10:00:00', usd: 21, tokens: 2100 })
    await runUsageRollup(t.db)
    const [row] = await t.client<{ stamped: boolean; held: boolean }[]>`
      SELECT (SELECT rebuilt_at FROM usage_rollup_slice WHERE day = '2026-09-13'::date AND tool = 'claude-code')
               >= (SELECT MAX(ts_recorded) FROM attribution_record WHERE claude_session_id = 'conv-stamp') AS stamped,
             EXISTS (SELECT 1 FROM usage_session_daily WHERE session_key = 'conv-stamp') AS held`
    expect(row!.held).toBe(true)
    expect(row!.stamped).toBe(true)
    await expectFoots()
  })
})
