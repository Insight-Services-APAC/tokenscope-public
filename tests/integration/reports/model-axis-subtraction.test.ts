// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { fetchAcrossDrivers } from '../../../server/reporting/across-regions'
import { getUnallocatedSummary } from '../../../server/utils/me-queries'
import {
  PROVIDER_USAGE_MODEL_KEY,
  UNATTRIBUTED_MODEL_KEY,
  modelBucketKind,
} from '../../../shared/reports/model-attribution'

type Tx = PostgresJsDatabase<Record<string, unknown>>

let t: TestDb
let tx: Tx
let regionId = ''
let unitId = ''
let tmA = ''
let tmB = ''
let tmC = ''
let tmD = ''
let tmE = ''

const WIN = { startIso: '2026-09-01T00:00:00.000Z', endIso: '2026-10-01T00:00:00.000Z' }

async function keySums(teammateId: string, provenance: string) {
  return [
    ...(await t.client<
      { tool: string; day: string; usd: string; tokens: string; rows: number }[]
    >`
      SELECT tool, ts_event::date::text AS day,
             SUM(cost_usd)::text AS usd, SUM(tokens)::text AS tokens, COUNT(*)::int AS rows
      FROM v_complete_usage
      WHERE teammate_id = ${teammateId}::uuid AND usage_provenance = ${provenance}
      GROUP BY tool, ts_event::date
      ORDER BY tool, day`),
  ]
}

beforeAll(async () => {
  t = await startTestDb()
  tx = t.db as unknown as Tx
  const c = t.client

  await c`INSERT INTO region (code, display_name) VALUES ('mas', 'Model Axis Region')`
  ;[{ id: regionId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='mas'`
  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'mas'::ltree, 'mas-cc', 'MAS CC', 'practice', true)`
  ;[{ id: unitId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='mas-cc'`

  const mkTeammate = async (email: string) => {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${regionId}::uuid, ${unitId}::uuid)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  tmA = await mkTeammate('a@mas.test')
  tmB = await mkTeammate('b@mas.test')
  tmC = await mkTeammate('c@mas.test')
  tmD = await mkTeammate('d@mas.test')
  tmE = await mkTeammate('e@mas.test')

  const fill = async (
    tm: string,
    day: string,
    tool: string,
    usd: number,
    tokens: number,
    gapReason: string | null,
  ) => {
    await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, model_gap_reason)
      VALUES (${tm}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${day}::date, ${tool}, ${usd}, ${tokens}, 'api-reconciled', ${gapReason})`
    const [r] = await c<{ id: string }[]>`
      SELECT id::text AS id FROM unaccounted_usage
      WHERE teammate_id=${tm}::uuid AND day=${day}::date AND tool=${tool}`
    return r!.id
  }
  const child = async (uuId: string, model: string, usd: number, tokens: number) => {
    await c`INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens)
      VALUES (${uuId}::uuid, ${model}, ${usd}, ${tokens})`
  }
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
      VALUES ('anthropic-analytics-api', 'anthropic', ${tm}::uuid, 'x@mas.test',
              ${day}::date, ${tool}, ${model}, 'tokens', ${usd},
              ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
  }
  const tokenFact = async (
    tm: string,
    day: string,
    tool: string,
    model: string,
    input: number,
    output: number,
  ) => {
    await c`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         input_tokens, output_tokens, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('anthropic-analytics-api', 'anthropic', ${tm}::uuid, 'x@mas.test',
              ${day}::date, ${tool}, ${model}, NULL, NULL,
              ${input}, ${output}, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
  }
  const agentDay = async (tm: string, day: string, usd: number) => {
    await c`INSERT INTO reconciliation_record
        (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
         cost_owning_unit_id, actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd,
         spend_class, disposition, status)
      VALUES (${tm}::uuid, 'github', 'ent-mas', ${day}::date, 'copilot_coding_agent',
              'teammate', ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              '10', 'ai-credits', ${String(usd)}, '0', ${String(usd)},
              'indicative', 'ingest_only', 'proposed')`
  }

  const instA = randomUUID()
  await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, cost_owning_unit_id, project_code_hash, raw_project_code)
    VALUES (${instA}::uuid, 'oid-a@mas.test', ${tmA}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'h', 'P')`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instA}::uuid, ${tmA}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'input', 80000, 40, 'tier-1', 'estimated', '2026-09-05T00:00:00Z'::timestamptz, 'conv-mas-a')`
  const fa1 = await fill(tmA, '2026-09-06', 'claude-code', 9, 18000, null)
  await child(fa1, 'claude-sonnet-4-6', 6, 12000)
  await child(fa1, 'claude-opus-4-6', 2, 4000)
  await fill(tmA, '2026-09-08', 'copilot-cli', 30, 0, 'provider-day-grain')
  await fill(tmA, '2026-09-09', 'claude-code', 5, 1000, 'awaiting-provider-detail')
  await fill(tmA, '2026-09-10', 'copilot-cli', 4, 0, 'mystery-reason')
  await surface(tmA, '2026-09-07', 'claude-ai', 17)
  await fact(tmA, '2026-09-07', 'claude-ai', 'claude-haiku-4-6', 10)
  await agentDay(tmA, '2026-09-12', 13)

  await surface(tmB, '2026-09-05', 'claude-cowork', 17)
  await fact(tmB, '2026-09-05', 'claude-cowork', 'claude-haiku-4-6', 10)
  await fact(tmB, '2026-09-05', 'claude-cowork', 'claude-sonnet-4-6', 7)
  await tokenFact(tmB, '2026-09-05', 'claude-cowork', 'claude-haiku-4-6', 700, 500)
  await tokenFact(tmB, '2026-09-05', 'claude-cowork', 'claude-sonnet-4-6', 500, 300)
  await agentDay(tmB, '2026-09-06', 11)

  await surface(tmC, '2026-09-05', 'claude-office', 5)
  await fact(tmC, '2026-09-05', 'claude-office', 'claude-opus-4-6', 8)

  await surface(tmD, '2026-09-05', 'claude-ai', 20)
  await surface(tmD, '2026-09-06', 'claude-slack', 6)
  const fd1 = await fill(tmD, '2026-09-07', 'claude-code', 9, 18000, null)
  await child(fd1, 'claude-sonnet-4-6', 6, 12000)
  await child(fd1, 'claude-opus-4-6', 2, 4000)

  const fe1 = await fill(tmE, '2026-10-05', 'claude-code', 10, 5000, null)
  await child(fe1, 'claude-sonnet-4-6', 10, 3000)
  await surface(tmE, '2026-10-06', 'claude-ai', 8)
  await fact(tmE, '2026-10-06', 'claude-ai', 'claude-haiku-4-6', 8)

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('arm 2: view Σ per (teammate, day, tool) = the parent, exactly', () => {
  it('a fanned key sums back to its parent in money AND tokens', async () => {
    const keys = await keySums(tmA, 'api-reconciled')
    const fa1 = keys.find((k) => k.day === '2026-09-06')!
    expect(Number(fa1.usd)).toBeCloseTo(9, 6)
    expect(Number(fa1.tokens)).toBe(18000)
    expect(fa1.rows).toBe(3)
  })

  it('childless parents surface once, whole, reason-typed — never dropped, never split', async () => {
    const keys = await keySums(tmA, 'api-reconciled')
    for (const [day, usd] of [
      ['2026-09-08', 30],
      ['2026-09-09', 5],
      ['2026-09-10', 4],
    ] as const) {
      const k = keys.find((x) => x.day === day)!
      expect(Number(k.usd)).toBeCloseTo(usd, 6)
      expect(k.rows).toBe(1)
    }
  })

  it('the untagged worklist grain is unchanged: ONE taggable item per fill day', async () => {
    const { unallocated } = await getUnallocatedSummary(
      tx,
      tmD,
      '2026-09-01T00:00:00.000Z',
      1000,
      '2026-09-30T00:00:00.000Z',
    )
    expect(unallocated.needs_tagging_days).toBe(1)
    expect(Number(unallocated.untagged_cost_usd)).toBeCloseTo(9, 2)
  })
})

describe('arm 3: observed fan-out with an exact remainder', () => {
  it('a fully-modelled surface day emits NO NULL-model row at all', async () => {
    const rows = [
      ...(await t.client<{ model: string | null; usd: string; reason: string | null }[]>`
        SELECT model, cost_usd::text AS usd, model_gap_reason AS reason
        FROM v_complete_usage
        WHERE teammate_id = ${tmB}::uuid AND tool = 'claude-cowork'
        ORDER BY model`),
    ]
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.model !== null)).toBe(true)
    expect(rows.find((r) => r.model === 'claude-haiku-4-6')!.usd).toBe('10.000000')
    expect(rows.find((r) => r.model === 'claude-sonnet-4-6')!.usd).toBe('7.000000')
  })

  it('a copilot-agent day is ONE provider-day-grain row equal to the vtd total', async () => {
    const rows = [
      ...(await t.client<{ model: string | null; usd: string; reason: string | null }[]>`
        SELECT model, cost_usd::text AS usd, model_gap_reason AS reason
        FROM v_complete_usage
        WHERE teammate_id = ${tmB}::uuid AND tool = 'copilot-agent'`),
    ]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.model).toBeNull()
    expect(rows[0]!.reason).toBe('provider-day-grain')
    expect(Number(rows[0]!.usd)).toBeCloseTo(11, 6)
  })

  it('arm-3 Σ per key ALWAYS equals vtd.usage_usd — every seeded key, both teammates', async () => {
    for (const tm of [tmA, tmB]) {
      const perKey = await keySums(tm, 'provider-usage')
      const vtd = [
        ...(await t.client<{ tool: string; day: string; usd: string }[]>`
          SELECT tool, day::text AS day, usage_usd::text AS usd
          FROM v_teammate_usage_daily
          WHERE teammate_id = ${tm}::uuid
            AND tool IN ('copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
                         'claude-chrome', 'claude-design', 'claude-slack', 'claude-other')`),
      ]
      expect(vtd.length).toBeGreaterThan(0)
      for (const v of vtd) {
        const k = perKey.find((x) => x.tool === v.tool && x.day === v.day)!
        expect(k, `${v.tool} ${v.day}`).toBeDefined()
        expect(Number(k.usd)).toBeCloseTo(Number(v.usd), 6)
      }
    }
  })
})

describe('drivers: sum-back holds on every axis, and every remainder is reason-typed', () => {
  it('test 10: Σ rows = headline on every axis, model included', async () => {
    for (const axis of ['model', 'teammate', 'surface', 'practice', 'project'] as const) {
      const d = await fetchAcrossDrivers(tx, WIN, axis)
      const sum = d.rows.reduce((a, r) => a + r.usd, 0)
      expect(sum, `axis=${axis}`).toBeCloseTo(d.headlineUsd, 6)
    }
  })

  it('test 20: distinct reasons ride distinct rows and reconcile to the headline', async () => {
    const d = await fetchAcrossDrivers(tx, WIN, 'model')
    expect(d.headlineUsd).toBeCloseTo(186, 6)

    const byKey = new Map(d.rows.map((r) => [r.key, r]))
    expect(byKey.get(`${UNATTRIBUTED_MODEL_KEY}:provider-day-grain`)!.usd).toBeCloseTo(30, 6)
    expect(byKey.get(`${UNATTRIBUTED_MODEL_KEY}:awaiting-provider-detail`)!.usd).toBeCloseTo(5, 6)
    expect(byKey.get(`${PROVIDER_USAGE_MODEL_KEY}:provider-day-grain`)!.usd).toBeCloseTo(24, 6)
    expect(byKey.get(`${PROVIDER_USAGE_MODEL_KEY}:surface-remainder`)!.usd).toBeCloseTo(33, 6)
    expect(byKey.get(`${UNATTRIBUTED_MODEL_KEY}:unmodelled-provider-cost`)!.usd).toBeCloseTo(2, 6)
    expect(byKey.get(`${PROVIDER_USAGE_MODEL_KEY}:provider-revision-drift`)!.usd).toBeCloseTo(5, 6)

    const mystery = byKey.get(`${UNATTRIBUTED_MODEL_KEY}:mystery-reason`)!
    expect(mystery.usd).toBeCloseTo(4, 6)
    expect(mystery.gap_reason).toBe('mystery-reason')
    expect(modelBucketKind(mystery.key)).toBe('remainder')

    const named = d.rows.filter((r) => modelBucketKind(r.key) === 'model')
    const remainders = d.rows.filter((r) => modelBucketKind(r.key) === 'remainder')
    expect(named.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(83, 6)
    expect(remainders.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(103, 6)
    for (const r of remainders) expect(r.gap_reason, r.key).toBeTruthy()
    for (const r of named) expect(r.gap_reason).toBeUndefined()
    expect(byKey.get('claude-sonnet-4-6')!.usd).toBeCloseTo(59, 6)
    expect(byKey.get('claude-haiku-4-6')!.usd).toBeCloseTo(20, 6)
    expect(byKey.get('claude-opus-4-6')!.usd).toBeCloseTo(4, 6)
  })
})

describe('arm 3 overrun: stale facts above the vtd total are never emitted', () => {
  it('facts Σ > vtd → ONE unfanned provider-revision-drift row at the vtd total', async () => {
    const rows = [
      ...(await t.client<{ model: string | null; usd: string; reason: string | null }[]>`
        SELECT model, cost_usd::text AS usd, model_gap_reason AS reason
        FROM v_complete_usage
        WHERE teammate_id = ${tmC}::uuid AND tool = 'claude-office'`),
    ]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.model).toBeNull()
    expect(rows[0]!.reason).toBe('provider-revision-drift')
    expect(Number(rows[0]!.usd)).toBeCloseTo(5, 6)
  })

  it('correcting the facts resumes the fan-out — named row + typed remainder, Σ unchanged', async () => {
    await t.client`UPDATE provider_usage_fact SET cost_usd = 3
      WHERE teammate_id = ${tmC}::uuid AND tool = 'claude-office' AND model = 'claude-opus-4-6'`
    const rows = [
      ...(await t.client<{ model: string | null; usd: string; reason: string | null }[]>`
        SELECT model, cost_usd::text AS usd, model_gap_reason AS reason
        FROM v_complete_usage
        WHERE teammate_id = ${tmC}::uuid AND tool = 'claude-office'
        ORDER BY model NULLS LAST`),
    ]
    expect(rows).toHaveLength(2)
    expect(rows[0]!.model).toBe('claude-opus-4-6')
    expect(Number(rows[0]!.usd)).toBeCloseTo(3, 6)
    expect(rows[1]!.model).toBeNull()
    expect(rows[1]!.reason).toBe('surface-remainder')
    expect(Number(rows[1]!.usd)).toBeCloseTo(2, 6)
    expect(rows.reduce((a, r) => a + Number(r.usd), 0)).toBeCloseTo(5, 6)
  })
})

describe('untaggable_count counts KEYS, not view rows', () => {
  const summary = () =>
    getUnallocatedSummary(tx, tmD, '2026-09-01T00:00:00.000Z', 1000, '2026-09-30T00:00:00.000Z')

  it('is the hand-computed key count before AND after the facts land', async () => {
    const before = await summary()
    expect(before.unallocated.untaggable_count).toBe(2)
    expect(Number(before.unallocated.untaggable_cost_usd)).toBeCloseTo(26, 2)

    await t.client`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         region_id, org_unit_id, cost_owning_unit_id)
      VALUES
        ('anthropic-analytics-api', 'anthropic', ${tmD}::uuid, 'd@mas.test',
         '2026-09-05'::date, 'claude-ai', 'claude-haiku-4-6', 'tokens', 12,
         ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid),
        ('anthropic-analytics-api', 'anthropic', ${tmD}::uuid, 'd@mas.test',
         '2026-09-05'::date, 'claude-ai', 'claude-sonnet-4-6', 'tokens', 5,
         ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`

    const viewRows = await t.client`
      SELECT 1 FROM v_complete_usage
      WHERE teammate_id = ${tmD}::uuid AND tool = 'claude-ai' AND usage_provenance = 'provider-usage'`
    expect([...viewRows].length).toBe(3)

    const after = await summary()
    expect(after.unallocated.untaggable_count).toBe(2)
    expect(Number(after.unallocated.untaggable_cost_usd)).toBeCloseTo(26, 2)
  })
})

describe('token remainders (mig 0125): a token-only shortfall reaches the remainder row', () => {
  it('arm 2: a cost-exact/token-short parent emits a $0 remainder row with the missing tokens', async () => {
    const rows = [
      ...(await t.client<{ model: string | null; usd: string; tokens: string; reason: string | null }[]>`
        SELECT model, cost_usd::text AS usd, tokens::text AS tokens, model_gap_reason AS reason
        FROM v_complete_usage
        WHERE teammate_id = ${tmE}::uuid AND tool = 'claude-code'
          AND usage_provenance = 'api-reconciled'
        ORDER BY model NULLS LAST`),
    ]
    expect(rows).toHaveLength(2)
    expect(rows[0]!.model).toBe('claude-sonnet-4-6')
    expect(Number(rows[0]!.usd)).toBeCloseTo(10, 6)
    expect(Number(rows[0]!.tokens)).toBe(3000)
    expect(rows[1]!.model).toBeNull()
    expect(Number(rows[1]!.usd)).toBe(0)
    expect(Number(rows[1]!.tokens)).toBe(2000)
    expect(rows[1]!.reason).toBe('unmodelled-provider-cost')
    const key = (await keySums(tmE, 'api-reconciled')).find((k) => k.day === '2026-10-05')!
    expect(Number(key.usd)).toBeCloseTo(10, 6)
    expect(Number(key.tokens)).toBe(5000)
  })

  it('arm 3: a cost-exact surface day with unmodelled tokens emits the $0 token remainder', async () => {
    const rows = [
      ...(await t.client<{ model: string | null; usd: string; tokens: string; reason: string | null }[]>`
        SELECT model, cost_usd::text AS usd, tokens::text AS tokens, model_gap_reason AS reason
        FROM v_complete_usage
        WHERE teammate_id = ${tmE}::uuid AND tool = 'claude-ai'
        ORDER BY model NULLS LAST`),
    ]
    expect(rows).toHaveLength(2)
    expect(rows[0]!.model).toBe('claude-haiku-4-6')
    expect(Number(rows[0]!.usd)).toBeCloseTo(8, 6)
    expect(rows[1]!.model).toBeNull()
    expect(rows[1]!.reason).toBe('surface-remainder')
    expect(Number(rows[1]!.usd)).toBe(0)
    expect(Number(rows[1]!.tokens)).toBe(2000)
  })

  it('token totals are conserved per key across the WHOLE fixture, both arms', async () => {
    const arm2Mismatches = [
      ...(await t.client`
        SELECT uu.teammate_id::text AS tm, uu.day::text AS day, uu.tool,
               COALESCE(uu.tokens, 0)::bigint AS parent_tokens,
               COALESCE(v.sum_tokens, -1)::bigint AS view_tokens
        FROM unaccounted_usage uu
        LEFT JOIN (
          SELECT teammate_id, ts_event::date AS day, tool, SUM(tokens)::bigint AS sum_tokens
          FROM v_complete_usage
          WHERE usage_provenance = 'api-reconciled'
          GROUP BY teammate_id, ts_event::date, tool
        ) v ON v.teammate_id = uu.teammate_id AND v.day = uu.day AND v.tool = uu.tool
        WHERE uu.cost_usd > 0
          AND uu.tool NOT IN ('copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
                              'claude-chrome', 'claude-design', 'claude-slack', 'claude-other')
          AND COALESCE(v.sum_tokens, -1) <> COALESCE(uu.tokens, 0)`),
    ]
    expect(arm2Mismatches).toEqual([])

    const arm3Mismatches = [
      ...(await t.client`
        SELECT vtd.teammate_id::text AS tm, vtd.day::text AS day, vtd.tool,
               COALESCE(vtd.tokens, 0)::bigint AS vtd_tokens,
               COALESCE(v.sum_tokens, -1)::bigint AS view_tokens
        FROM v_teammate_usage_daily vtd
        LEFT JOIN (
          SELECT teammate_id, ts_event::date AS day, tool, SUM(tokens)::bigint AS sum_tokens
          FROM v_complete_usage
          WHERE usage_provenance = 'provider-usage'
          GROUP BY teammate_id, ts_event::date, tool
        ) v ON v.teammate_id = vtd.teammate_id AND v.day = vtd.day AND v.tool = vtd.tool
        WHERE vtd.usage_usd > 0
          AND vtd.tool IN ('copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
                           'claude-chrome', 'claude-design', 'claude-slack', 'claude-other')
          AND COALESCE(v.sum_tokens, -1) <> COALESCE(vtd.tokens, 0)`),
    ]
    expect(arm3Mismatches).toEqual([])
  })
})
