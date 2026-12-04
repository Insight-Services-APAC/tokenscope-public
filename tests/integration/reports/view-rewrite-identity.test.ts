// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'

let t: TestDb
let regionId = ''
let unitId = ''
let tmA = ''
let tmB = ''

beforeAll(async () => {
  t = await startTestDb()
  const c = t.client

  await c`INSERT INTO region (code, display_name) VALUES ('vri', 'View Rewrite Region')`
  ;[{ id: regionId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='vri'`
  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'vri'::ltree, 'vri-cc', 'VRI CC', 'practice', true)`
  ;[{ id: unitId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='vri-cc'`

  const mkTeammate = async (email: string) => {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${regionId}::uuid, ${unitId}::uuid)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  tmA = await mkTeammate('a@vri.test')
  tmB = await mkTeammate('b@vri.test')

  const surface = async (tm: string, day: string, tool: string, usd: number) => {
    await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
        region_id, org_unit_id, cost_owning_unit_id, dimension_source)
      VALUES (${tm}::uuid, ${day}::date, ${tool}, 1000, 1000, ${usd}, 'anthropic-analytics-api',
        ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'ingest-snapshot')`
  }
  const fact = async (tm: string, day: string, tool: string, model: string, usd: number) => {
    await c`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('anthropic-analytics-api', 'anthropic', ${tm}::uuid, 'x@vri.test',
              ${day}::date, ${tool}, ${model}, 'tokens', ${usd},
              ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
  }
  const tokenFact = async (tm: string, day: string, tool: string, model: string, input: number, output: number) => {
    await c`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         input_tokens, output_tokens, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('anthropic-analytics-api', 'anthropic', ${tm}::uuid, 'x@vri.test',
              ${day}::date, ${tool}, ${model}, NULL, NULL,
              ${input}, ${output}, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
  }
  const agentDay = async (tm: string, day: string, usd: number) => {
    await c`INSERT INTO reconciliation_record
        (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
         cost_owning_unit_id, actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd,
         spend_class, disposition, status)
      VALUES (${tm}::uuid, 'github', 'ent-vri', ${day}::date, 'copilot_coding_agent',
              'teammate', ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              '10', 'ai-credits', ${String(usd)}, '0', ${String(usd)},
              'indicative', 'ingest_only', 'proposed')`
  }
  const fill = async (tm: string, day: string, tool: string, usd: number, tokens: number, gapReason: string | null) => {
    await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, model_gap_reason)
      VALUES (${tm}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${day}::date, ${tool}, ${usd}, ${tokens}, 'api-reconciled', ${gapReason})`
    const [r] = await c<{ id: string }[]>`
      SELECT id::text AS id FROM unaccounted_usage
      WHERE teammate_id=${tm}::uuid AND day=${day}::date AND tool=${tool}`
    return r!.id
  }

  await surface(tmA, '2026-09-05', 'claude-cowork', 17)
  await fact(tmA, '2026-09-05', 'claude-cowork', 'claude-haiku-4-6', 10)
  await fact(tmA, '2026-09-05', 'claude-cowork', 'claude-sonnet-4-6', 7)
  await tokenFact(tmA, '2026-09-05', 'claude-cowork', 'claude-haiku-4-6', 700, 500)
  await tokenFact(tmA, '2026-09-05', 'claude-cowork', 'claude-sonnet-4-6', 500, 300)
  await surface(tmA, '2026-09-06', 'claude-ai', 17)
  await fact(tmA, '2026-09-06', 'claude-ai', 'claude-haiku-4-6', 10)
  await surface(tmA, '2026-09-10', 'claude-ai', 8)
  await fact(tmA, '2026-09-10', 'claude-ai', 'claude-haiku-4-6', 5)
  await surface(tmA, '2026-09-07', 'claude-office', 9)
  await fact(tmA, '2026-09-07', 'claude-office', 'claude-haiku-4-6', 9)
  await tokenFact(tmA, '2026-09-07', 'claude-office', 'claude-haiku-4-6', 800, 400)
  await surface(tmA, '2026-09-08', 'claude-chrome', 6)
  await agentDay(tmA, '2026-09-09', 13)

  await surface(tmB, '2026-09-05', 'claude-office', 5)
  await fact(tmB, '2026-09-05', 'claude-office', 'claude-haiku-4-6', 8)
  await fact(tmB, '2026-09-06', 'claude-slack', 'claude-haiku-4-6', 4)
  const inst = randomUUID()
  await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, cost_owning_unit_id, project_code_hash, raw_project_code)
    VALUES (${inst}::uuid, 'oid-b@vri.test', ${tmB}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'h', 'P')`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${inst}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'input', 80000, 40, 'tier-1', 'estimated', '2026-09-05T00:00:00Z'::timestamptz, 'conv-vri-b')`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${inst}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'input', 5000, 3, 'tier-1', 'estimated', '2026-09-06T00:00:00Z'::timestamptz, 'conv-vri-q')`
  await c`INSERT INTO session_quarantine
      (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
    VALUES ('conv-vri-q', ${inst}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid,
            '2026-09-06T00:00:00Z'::timestamptz, '2026-09-06T01:00:00Z'::timestamptz,
            '2026-09-01T00:00:00Z'::timestamptz, 3, 5000, 'api-uncorroborated')`
  const fb1 = await fill(tmB, '2026-09-07', 'claude-code', 9, 18000, null)
  await c`INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens)
    VALUES (${fb1}::uuid, 'claude-sonnet-4-6', 6, 12000), (${fb1}::uuid, 'claude-opus-4-6', 2, 4000)`
  const fb2 = await fill(tmB, '2026-09-08', 'claude-code', 10, 5000, null)
  await c`INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens)
    VALUES (${fb2}::uuid, 'claude-sonnet-4-6', 10, 3000)`

  const src = await readFile(
    join(process.cwd(), 'drizzle/migrations/0125_complete_usage_token_remainder.sql'),
    'utf8',
  )
  const createStmt = src.slice(
    src.indexOf('CREATE OR REPLACE VIEW v_complete_usage'),
    src.indexOf('COMMENT ON VIEW'),
  )
  expect(createStmt.length).toBeGreaterThan(1000)
  await c.unsafe(
    createStmt.replace(
      'CREATE OR REPLACE VIEW v_complete_usage',
      'CREATE VIEW v_complete_usage_0125',
    ),
  )
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('T1 — 0126 ≡ 0125 (byte-identity by EXCEPT ALL, both directions)', () => {
  let cols = ''

  it("today's view still has every 0125 column, and has only appended to them", async () => {
    const of = async (view: string) =>
      (
        await t.client<{ c: string }[]>`
          SELECT column_name::text AS c FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = ${view}
           ORDER BY ordinal_position`
      ).map((r) => r.c)
    const then = await of('v_complete_usage_0125')
    const now = await of('v_complete_usage')
    expect(then.length).toBeGreaterThan(10)
    expect(now.slice(0, then.length)).toEqual(then)
    expect(now.slice(then.length)).toEqual(['project_basis', 'credits'])
    cols = then.map((c) => `"${c}"`).join(', ')
  })

  it('0126 minus 0125 is empty', async () => {
    expect(cols).not.toBe('')
    const rows = await t.client.unsafe<{ n: number }[]>(`
      SELECT COUNT(*)::int AS n FROM (
        SELECT ${cols} FROM v_complete_usage
        EXCEPT ALL
        SELECT ${cols} FROM v_complete_usage_0125
      ) d`)
    expect(rows[0]!.n).toBe(0)
  })

  it('0125 minus 0126 is empty', async () => {
    expect(cols).not.toBe('')
    const rows = await t.client.unsafe<{ n: number }[]>(`
      SELECT COUNT(*)::int AS n FROM (
        SELECT ${cols} FROM v_complete_usage_0125
        EXCEPT ALL
        SELECT ${cols} FROM v_complete_usage
      ) d`)
    expect(rows[0]!.n).toBe(0)
  })

  it('the estate actually exercises the arm-3 states (the proof has teeth)', async () => {
    const reasons = await t.client<{ reason: string | null; n: number }[]>`
      SELECT model_gap_reason AS reason, COUNT(*)::int AS n
      FROM v_complete_usage
      WHERE usage_provenance = 'provider-usage'
      GROUP BY model_gap_reason ORDER BY reason NULLS FIRST`
    const byReason = Object.fromEntries(reasons.map((r) => [r.reason ?? 'null', r.n]))
    expect(byReason['null']).toBeGreaterThanOrEqual(4)
    expect(byReason['surface-remainder']).toBeGreaterThanOrEqual(2)
    expect(byReason['provider-day-grain']).toBe(1)
    expect(byReason['provider-revision-drift']).toBe(1)
    const zeroDollar = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM v_complete_usage
      WHERE usage_provenance = 'provider-usage' AND cost_usd = 0 AND tokens > 0
        AND model_gap_reason = 'surface-remainder'`
    expect(zeroDollar[0]!.n).toBe(1)
    const orphan = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM v_complete_usage
      WHERE tool = 'claude-slack'`
    expect(orphan[0]!.n).toBe(0)
  })
})

describe('T2 — the 0126 plan shape cannot silently revert', () => {
  const planFor = async () => {
    const rows = await t.client<{ 'QUERY PLAN': string }[]>`
      EXPLAIN (COSTS OFF)
      SELECT SUM(cost_usd) FROM v_complete_usage
      WHERE ts_event >= '2026-09-01T00:00:00Z'::timestamptz
        AND ts_event <  '2026-10-01T00:00:00Z'::timestamptz`
    return rows.map((r) => r['QUERY PLAN']).join('\n')
  }

  it('arm 3a reads the window aggregate, not the fk×fm double CTE join', async () => {
    const plan = await planFor()
    expect(plan).toMatch(/WindowAgg/)
    expect(plan).not.toMatch(/CTE Scan on arm3_fact/)
  })

  it('0135: a teammate-scoped read pushes the qual into provider_usage_fact', async () => {
    const rows = await t.client<{ 'QUERY PLAN': string }[]>`
      EXPLAIN (COSTS OFF)
      SELECT SUM(cost_usd) FROM v_complete_usage
      WHERE teammate_id = ${tmA}::uuid
        AND ts_event >= '2026-09-01T00:00:00Z'::timestamptz
        AND ts_event <  '2026-10-01T00:00:00Z'::timestamptz`
    const lines = rows.map((r) => r['QUERY PLAN'])
    const scanIdx = lines
      .map((l, i) => (/(Scan (on|using) [^ ]*provider_usage_fact)/.test(l) ? i : -1))
      .filter((i) => i >= 0)
    expect(scanIdx.length).toBeGreaterThanOrEqual(2)
    for (const i of scanIdx) {
      const window = lines.slice(i, i + 4).join('\n')
      expect(window).toMatch(/teammate_id = /)
    }
  })

  it('the 0125 shape (the comparison operand) really does show the old markers', async () => {
    const rows = await t.client<{ 'QUERY PLAN': string }[]>`
      EXPLAIN (COSTS OFF)
      SELECT SUM(cost_usd) FROM v_complete_usage_0125
      WHERE ts_event >= '2026-09-01T00:00:00Z'::timestamptz
        AND ts_event <  '2026-10-01T00:00:00Z'::timestamptz`
    const plan = rows.map((r) => r['QUERY PLAN']).join('\n')
    expect(plan).not.toMatch(/WindowAgg/)
    expect(plan.match(/CTE Scan on arm3_fact_key/g)?.length ?? 0).toBe(2)
  })

  it('the three 0126 expression indexes exist with their exact expressions (r1-M3)', async () => {
    const rows = await t.client<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE indexname IN ('unaccounted_usage_day_utc_idx', 'actual_spend_date_utc_idx',
                          'reconciliation_record_period_date_utc_idx')
      ORDER BY indexname`
    expect(rows.map((r) => r.indexname)).toEqual([
      'actual_spend_date_utc_idx',
      'reconciliation_record_period_date_utc_idx',
      'unaccounted_usage_day_utc_idx',
    ])
    for (const r of rows) {
      expect(r.indexdef).toMatch(/::timestamp without time zone AT TIME ZONE 'UTC'::text/)
    }
  })

  it('the 0134 provider_usage_fact date indexes exist (the pushdown targets)', async () => {
    const rows = await t.client<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE indexname IN ('provider_usage_fact_date_idx', 'provider_usage_fact_date_utc_idx')
      ORDER BY indexname`
    expect(rows.map((r) => r.indexname)).toEqual([
      'provider_usage_fact_date_idx',
      'provider_usage_fact_date_utc_idx',
    ])
  })

  it('a window-bounded scan completes inside a generous bound', async () => {
    const t0 = performance.now()
    await t.client`
      SELECT SUM(cost_usd) FROM v_complete_usage
      WHERE ts_event >= '2026-09-01T00:00:00Z'::timestamptz
        AND ts_event <  '2026-10-01T00:00:00Z'::timestamptz`
    expect(performance.now() - t0).toBeLessThan(5_000)
  })
})
