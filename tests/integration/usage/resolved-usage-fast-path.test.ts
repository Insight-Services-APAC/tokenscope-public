// @vitest-environment node

// why(perf): the fast path of v_resolved_usage must not move a figure, so the view before it is kept under another name and compared with it row for row.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { resolvedUsage0202Sql } from '../helpers/resolved-usage-0202'

let t: TestDb
let regionId = ''
let unitId = ''
let personId = ''
let otherId = ''
let shadowId = ''
let shadowInstanceId = ''
let instanceId = ''

const P = {
  A: '9a1e0000-0000-4000-8000-00000000000a',
  B: '9a1e0000-0000-4000-8000-00000000000b',
  C: '9a1e0000-0000-4000-8000-00000000000c',
  E: '9a1e0000-0000-4000-8000-00000000000e',
  F: '9a1e0000-0000-4000-8000-00000000000f',
}
const SRC = '9a1e0000-0000-4000-8000-000000000101'
const day = (n: number) => `2026-04-${String(n).padStart(2, '0')}`


async function attribution(
  d: number,
  o: { project?: string | null; basis?: string | null; usd: number; tokens: number; session: string; activity?: string },
): Promise<void> {
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, project_basis, activity, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instanceId}::uuid, ${personId}::uuid, ${regionId}::uuid, ${unitId}::uuid,
            ${o.project ?? null}::uuid, ${o.basis ?? null}, ${o.activity ?? null}, 'claude-code', 'claude-sonnet-4-6', 'input',
            ${o.tokens}, ${o.usd}, 'tier-1', 'estimated',
            (${day(d)}::date + time '12:00') AT TIME ZONE 'UTC', ${o.session})`
}

async function restOfDay(
  who: string,
  d: number,
  tool: string,
  o: { usd: number; tokens: number; credits?: number; project?: string; basis?: string },
): Promise<void> {
  await t.client`INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits, project_id, project_basis)
    VALUES (${who}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${day(d)}::date, ${tool}, ${o.usd}, ${o.tokens},
            ${o.credits ?? null}, ${o.project ?? null}::uuid, ${o.basis ?? null})`
}

type Share = { p: string; pct: number; b: 'assigned' | 'own-default'; src?: string; act?: string }
async function effective(who: string, tool: string, from: number, to: number, shares: Share[]): Promise<void> {
  await t.client`INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
    VALUES (${who}::uuid, ${tool}, daterange(${day(from)}::date, ${day(to)}::date), ${shares[0]!.b}, ${SRC}::uuid,
            ${JSON.stringify(shares)}::jsonb)`
}
const own = (p: string, pct: number): Share => ({ p, pct, b: 'own-default', src: SRC })
const asg = (p: string, pct: number, act?: string): Share => ({ p, pct, b: 'assigned', src: SRC, act })

beforeAll(async () => {
  t = await startTestDb()

  await t.client`INSERT INTO region (code, display_name) VALUES ('rf', 'Fast path')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = 'rf'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'rf'::ltree, 'rf', 'RF', 'bu', true)`
  ;[{ id: unitId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = 'rf'`

  const person = async (key: string, provisional = false): Promise<string> => {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, provisional)
      VALUES (${'oid-' + key}, ${key + '@rf.test'}, ${key}, ${regionId}::uuid, ${unitId}::uuid, ${provisional})
      RETURNING id::text AS id`
    return r!.id
  }
  personId = await person('fast-p')
  otherId = await person('fast-q')
  shadowId = await person('fast-shadow', true)

  const project = async (id: string, code: string, end: string | null) => {
    await t.client`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
      VALUES (${id}::uuid, ${code}, ${'h-' + code}, ${code}, 'internal', ${regionId}::uuid, ${unitId}::uuid, ${end}::timestamptz)`
  }
  await project(P.A, 'FA', null)
  await project(P.B, 'FB', null)
  await project(P.C, 'FC', null)
  await project(P.E, 'FE', `${day(4)}T12:00:00Z`)
  await project(P.F, 'FF', `${day(16)}T12:00:00Z`)

  ;[{ id: instanceId }] = await t.client<{ id: string }[]>`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'p-fast', ${personId}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, 'h', 'P')
    RETURNING instance_id::text AS id`
  ;[{ id: shadowInstanceId }] = await t.client<{ id: string }[]>`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id,
       attestation_state, identity_state, claimed_email)
    VALUES (gen_random_uuid(), 'provisional:fast-shadow', ${shadowId}::uuid, 'claude-code',
            ${regionId}::uuid, ${unitId}::uuid, 'unassigned', 'provisional', 'fast-shadow@rf.test')
    RETURNING instance_id::text AS id`

  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget)
    VALUES ('policy', true, false)
    ON CONFLICT (key) DO UPDATE SET m365_copilot = true`
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`

  await attribution(1, { project: P.A, basis: 'person-tag', usd: 1.234567, tokens: 1001, session: 's-own-tag' })
  await attribution(2, { project: P.A, basis: null, usd: 0.000003, tokens: 7, session: 's-before-basis' })
  await attribution(3, { project: null, basis: 'person-none', usd: 2.5, tokens: 100, session: 's-person-none' })
  await restOfDay(personId, 24, 'claude-code', { usd: 3.333333, tokens: 333, project: undefined, basis: 'person-none' })
  await restOfDay(personId, 22, 'm365-copilot', { usd: 0, tokens: 0, credits: 5.5, project: P.A, basis: 'person-tag' })
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
       fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state, billing_lane)
    VALUES (${shadowInstanceId}::uuid, ${shadowId}::uuid, ${regionId}::uuid, ${unitId}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'input', 1000, 4, 'tier-1', 'estimated',
            (${day(5)}::date + time '12:00') AT TIME ZONE 'UTC', 's-provisional', 'provisional', 'self-billed')`

  await effective(personId, 'claude-code', 10, 11, [own(P.A, 100)])
  await effective(personId, '*', 10, 11, [own(P.B, 100)])
  await restOfDay(personId, 10, 'claude-code', { usd: 7.777777, tokens: 777 })
  await effective(personId, 'claude-code', 12, 13, [asg(P.A, 40, 'coding'), asg(P.B, 35, 'review'), asg(P.C, 25)])
  await restOfDay(personId, 12, 'claude-code', { usd: 0.100001, tokens: 1001 })
  await effective(personId, 'claude-code', 13, 14, [own(P.A, 33.3333), own(P.B, 33.3333), own(P.C, 33.3333)])
  await restOfDay(personId, 13, 'claude-code', { usd: 0.000002, tokens: 2 })
  await effective(personId, 'claude-code', 14, 15, [own(P.A, 60), own(P.B, 25)])
  await restOfDay(personId, 14, 'claude-code', { usd: 10, tokens: 999 })
  await effective(personId, 'claude-code', 15, 16, [own(P.A, 50), own(P.E, 50)])
  await restOfDay(personId, 15, 'claude-code', { usd: 4.000001, tokens: 51 })
  await effective(personId, 'claude-code', 16, 17, [own(P.A, 50), own(P.F, 50)])
  await restOfDay(personId, 16, 'claude-code', { usd: 1.5, tokens: 11 })
  await restOfDay(personId, 17, 'claude-code', { usd: 6, tokens: 6 })
  await effective(personId, '*', 18, 19, [own(P.A, 70), own(P.B, 30)])
  await restOfDay(personId, 18, 'codex', { usd: 9.999999, tokens: 12345 })
  await restOfDay(personId, 20, 'codex', { usd: 1, tokens: 1 })
  await effective(personId, '*', 21, 22, [own(P.A, 50), own(P.B, 30), own(P.C, 20)])
  await restOfDay(personId, 21, 'm365-copilot', { usd: 0.333333, tokens: 0, credits: 100.0001 })
  await restOfDay(personId, 23, 'm365-copilot', { usd: 0.5, tokens: 0, credits: 12.3456 })
  await attribution(25, { project: P.A, basis: 'person-tag', usd: -3.333333, tokens: 10, session: 's-neg-own' })
  await attribution(26, { project: null, basis: null, usd: -1.000001, tokens: 101, session: 's-neg-split' })
  await effective(personId, 'claude-code', 26, 27, [own(P.A, 60), own(P.B, 40)])
  await attribution(27, { project: null, basis: null, usd: 0.000001, tokens: 1, session: 's-micro' })
  await effective(personId, 'claude-code', 27, 28, [own(P.A, 33.3333), own(P.B, 33.3333), own(P.C, 33.3334)])
  await attribution(28, { project: P.A, basis: 'person-tag', usd: 1, tokens: 1, session: 's-act-own', activity: 'research' })
  await attribution(29, { project: null, basis: null, usd: 2, tokens: 2, session: 's-act-split', activity: 'writing' })
  await effective(personId, 'claude-code', 29, 30, [asg(P.A, 50, 'coding'), asg(P.B, 50, 'review')])
  await restOfDay(otherId, 10, 'claude-code', { usd: 2, tokens: 20 })

  await t.client.unsafe(resolvedUsage0202Sql('zz_v_resolved_usage_old'))
}, 120_000)

afterAll(async () => {
  await t.client.unsafe('DROP VIEW IF EXISTS zz_v_resolved_usage_old')
  await stopTestDb(t)
}, 30_000)

// why(invariant): later migrations append columns (0241: the work columns; 0258: unpriced tokens; 0264: unpriced records); the proof compares the columns the old definition had.
const APPENDED_SINCE = ['work_item', 'use_case', 'work_source', 'unpriced_tokens', 'unpriced_records']

const columnsOf = (rel: string) =>
  t.client.unsafe<{ attname: string; type: string }[]>(
    `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a
      WHERE a.attrelid = '${rel}'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
  )

async function oldColumnList(): Promise<string> {
  return (await columnsOf('zz_v_resolved_usage_old')).map((c) => `"${c.attname}"`).join(', ')
}

async function difference(a: string, b: string): Promise<unknown[]> {
  const cols = await oldColumnList()
  return t.client.unsafe(`SELECT * FROM (SELECT ${cols} FROM ${a} EXCEPT ALL SELECT ${cols} FROM ${b}) d`)
}

describe('v_resolved_usage fast path (issue 814)', () => {
  it('has the same columns, names, types and order as the definition before it, then only appended ones', async () => {
    const now = await columnsOf('v_resolved_usage')
    const old = await columnsOf('zz_v_resolved_usage_old')
    expect(now.length).toBeGreaterThan(15)
    expect(now.slice(0, old.length)).toEqual(old)
    expect(now.slice(old.length).map((c) => c.attname)).toEqual(APPENDED_SINCE)
  })

  it('each named case lands on the expected basis, share count and ranks', async () => {
    const at = async (who: string, d: number, tool: string) =>
      t.client<{ basis: string; share_rank: number; activity: string | null; cost_usd: string }[]>`
        SELECT basis, share_rank, activity, cost_usd::text AS cost_usd FROM v_resolved_usage
         WHERE teammate_id = ${who}::uuid AND tool = ${tool}
           AND (ts_event AT TIME ZONE 'UTC')::date = ${day(d)}::date
         ORDER BY share_rank`
    const shape = async (who: string, d: number, tool = 'claude-code') =>
      (await at(who, d, tool)).map((r) => `${r.share_rank}:${r.basis}`)
    expect(await shape(personId, 1)).toEqual(['1:own-tag'])
    expect(await shape(personId, 2)).toEqual(['1:before-basis'])
    expect(await shape(personId, 3)).toEqual(['1:own-tag'])
    expect(await shape(personId, 24)).toEqual(['1:own-tag'])
    expect(await shape(personId, 22, 'm365-copilot')).toEqual(['1:own-tag'])
    expect(await shape(personId, 5)).toEqual([])
    expect(await shape(personId, 10)).toEqual(['1:own-default'])
    expect(await shape(otherId, 10)).toEqual(['1:none'])
    expect(await shape(personId, 12)).toEqual(['1:assigned', '2:assigned', '3:assigned'])
    expect(await shape(personId, 13)).toEqual(['1:own-default', '2:own-default', '3:own-default', '4:none'])
    expect(await shape(personId, 14)).toEqual(['1:own-default', '2:own-default', '3:none'])
    expect(await shape(personId, 15)).toEqual(['1:own-default', '2:none'])
    expect(await shape(personId, 16)).toEqual(['1:own-default', '2:own-default'])
    expect(await shape(personId, 17)).toEqual(['1:none'])
    expect(await shape(personId, 18, 'codex')).toEqual(['1:own-default', '2:own-default'])
    expect(await shape(personId, 20, 'codex')).toEqual(['1:none'])
    expect(await shape(personId, 21, 'm365-copilot')).toEqual(['1:own-default', '2:own-default', '3:own-default'])
    expect(await shape(personId, 23, 'm365-copilot')).toEqual(['1:none'])
    expect(await shape(personId, 25)).toEqual(['1:own-tag'])
    expect((await at(personId, 25, 'claude-code'))[0]!.cost_usd).toBe('-3.333333')
    expect(await shape(personId, 26)).toEqual(['1:own-default', '2:own-default'])
    const neg = await at(personId, 26, 'claude-code')
    expect(neg.reduce((a, r) => a + Number(r.cost_usd), 0)).toBeCloseTo(-1.000001, 6)
    expect(await shape(personId, 27)).toEqual(['1:own-default', '2:own-default', '3:own-default'])
    const micro = await at(personId, 27, 'claude-code')
    expect(micro.reduce((a, r) => a + Number(r.cost_usd), 0)).toBeCloseTo(0.000001, 6)
    expect((await at(personId, 28, 'claude-code')).map((r) => r.activity)).toEqual(['research'])
    expect(await shape(personId, 29)).toEqual(['1:assigned', '2:assigned'])
    expect((await at(personId, 29, 'claude-code')).map((r) => r.activity)).toEqual(['writing', 'writing'])
    expect((await at(personId, 12, 'claude-code')).map((r) => r.activity ?? '(none)').sort()).toEqual(['(none)', 'coding', 'review'])
  })

  it('an effective row with an empty share list emits no row, as before (constraint dropped, then rolled back)', async () => {
    class Rollback extends Error {}
    let result: { now: number; old: number } | undefined
    try {
      await t.client.begin(async (tx) => {
        const [c] = await tx<{ name: string }[]>`
          SELECT conname AS name FROM pg_constraint
           WHERE conrelid = 'usage_effective'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%jsonb_array_length%'`
        await tx.unsafe(`ALTER TABLE usage_effective DROP CONSTRAINT "${c!.name}"`)
        await tx`INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
          VALUES (${otherId}::uuid, 'claude-code', daterange(${day(10)}::date, ${day(11)}::date), 'own-default',
                  ${SRC}::uuid, '[]'::jsonb)`
        const n = async (rel: string) =>
          Number(
            (await tx.unsafe<{ n: string }[]>(
              `SELECT count(*)::text AS n FROM ${rel} WHERE teammate_id = '${otherId}'::uuid AND tool = 'claude-code'`,
            ))[0]!.n,
          )
        result = { now: await n('v_resolved_usage'), old: await n('zz_v_resolved_usage_old') }
        throw new Rollback()
      })
    } catch (e) {
      if (!(e instanceof Rollback)) throw e
    }
    expect(result).toEqual({ now: 0, old: 0 })
  })

  it('the fixture reaches every branch', async () => {
    const rows = await t.client.unsafe<{ basis: string; tool: string; share_rank: number; credits: string | null; n: string }[]>(
      `SELECT basis, tool, share_rank, credits::text AS credits, count(*)::text AS n
         FROM v_resolved_usage GROUP BY 1, 2, 3, 4`,
    )
    const bases = new Set(rows.map((r) => r.basis))
    for (const b of ['own-tag', 'before-basis', 'none', 'own-default', 'assigned']) expect(bases.has(b), b).toBe(true)
    expect(Math.max(...rows.map((r) => r.share_rank))).toBeGreaterThanOrEqual(3)
    expect(rows.some((r) => r.credits !== null)).toBe(true)
    const [prov] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM v_complete_usage WHERE identity_state = 'provisional'`
    expect(Number(prov!.n)).toBeGreaterThan(0)
    for (const rel of ['v_resolved_usage', 'zz_v_resolved_usage_old']) {
      const [n] = await t.client.unsafe<{ n: string }[]>(`SELECT count(*)::text AS n FROM ${rel} WHERE identity_state = 'provisional'`)
      expect(Number(n!.n)).toBe(0)
    }
  })

  it('returns exactly the rows the definition before it returned, in both directions', async () => {
    const [counts] = await t.client.unsafe<{ a: string; b: string }[]>(
      `SELECT (SELECT count(*) FROM v_resolved_usage)::text AS a,
              (SELECT count(*) FROM zz_v_resolved_usage_old)::text AS b`,
    )
    expect(Number(counts!.a)).toBeGreaterThan(20)
    expect(counts!.a).toBe(counts!.b)
    expect(await difference('v_resolved_usage', 'zz_v_resolved_usage_old')).toEqual([])
    expect(await difference('zz_v_resolved_usage_old', 'v_resolved_usage')).toEqual([])
  })

  it('the comparison can fail: dropping the second share of every split row shows up', async () => {
    const cols = await oldColumnList()
    const rows = await t.client.unsafe(
      `SELECT * FROM (SELECT ${cols} FROM v_resolved_usage
                      EXCEPT ALL
                      SELECT ${cols} FROM zz_v_resolved_usage_old WHERE share_rank <> 2) d`,
    )
    expect(rows.length).toBeGreaterThan(0)
  })

  it('the dependent view still reads it', async () => {
    const [n] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM v_resolved_usage_current`
    expect(Number(n!.n)).toBeGreaterThan(20)
  })
})
