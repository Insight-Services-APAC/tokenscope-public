// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { WATERMARK_LOOKBACK_MS, type TelemetryReader, type UsageRecord } from '../../../server/azure/reader'

let t: TestDb

const APAC = '11111111-1111-1111-1111-111111111111'
const EMEA = '12121212-1212-1212-1212-121212121212'
const OU_APAC = '22222222-2222-2222-2222-222222222222'
const OU_EMEA = '23232323-2323-2323-2323-232323232323'
const TEAM = '33333333-3333-3333-3333-333333333333'
const INST_REG = '66666666-6666-6666-6666-666666666666'
const INST_APAC = '67676767-6767-6767-6767-676767676767'
const INST_EMEA = '68686868-6868-6868-6868-686868686868'
const INST_SLICE = '69696969-6969-4969-8969-696969696969'

const GLOBAL_CARD = '90000000-0000-4000-8000-000000000001'
const APAC_OLD = 'a0000000-0000-4000-8000-000000000001'
const APAC_CUR = 'a0000000-0000-4000-8000-000000000002'
const APAC_COU = 'a0000000-0000-4000-8000-000000000003' // CoU-scoped, must never be selected: TODO(#806)

class StubReader {
  constructor(public readonly map: Map<string, UsageRecord[]>) {}
  async getSessionUsage(sessionId: string, sinceTsEvent?: Date): Promise<UsageRecord[]> {
    const all = this.map.get(sessionId) ?? []
    if (!sinceTsEvent) return all
    const cutoff = sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS
    return all.filter((u) => new Date(u.tsEvent).getTime() > cutoff)
  }
}

const reader = (sid: string, recs: UsageRecord[]) =>
  new StubReader(new Map([[sid, recs]])) as unknown as TelemetryReader

const cardOf = async (inst: string, tsEvent: string) => {
  const rows = await t.client<
    { cost_usd: string; rate_card_id: string | null; rate_card_version: number | null }[]
  >`
    SELECT cost_usd::text AS cost_usd, rate_card_id::text AS rate_card_id, rate_card_version
    FROM attribution_record
    WHERE instance_id = ${inst}::uuid AND ts_event = ${tsEvent}::timestamptz`
  expect(rows.length).toBe(1)
  return rows[0]!
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES
      ('${APAC}','apac','APAC'),
      ('${EMEA}','emea','EMEA');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type) VALUES
      ('${OU_APAC}','${APAC}','apac.services'::ltree,'apac-svcs','APAC Services','bu'),
      ('${OU_EMEA}','${EMEA}','emea.services'::ltree,'emea-svcs','EMEA Services','bu');
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES ('${TEAM}','oid','dev@i.com','${APAC}','${OU_APAC}');
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
       tool, session_token_hash, ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id,
       attestation_state)
    VALUES
      ('${INST_REG}','oid','dev@i.com','${TEAM}',NULL,NULL,'claude-code','hReg',
       '2026-05-10T09:00:00Z','2026-05-10T11:00:00Z','${APAC}','${OU_APAC}',NULL,'unassigned'),
      ('${INST_APAC}','oid','dev@i.com','${TEAM}',NULL,NULL,'claude-code','hApac',
       '2026-05-01T09:00:00Z','2026-09-01T11:00:00Z','${APAC}','${OU_APAC}',NULL,'unassigned'),
      ('${INST_EMEA}','oid','dev@i.com','${TEAM}',NULL,NULL,'claude-code','hEmea',
       '2026-05-01T09:00:00Z','2026-09-01T11:00:00Z','${EMEA}','${OU_EMEA}',NULL,'unassigned'),
      ('${INST_SLICE}','oid','dev@i.com','${TEAM}',NULL,NULL,'claude-code','hSlice',
       '2026-05-01T09:00:00Z','2026-09-01T11:00:00Z','${APAC}','${OU_APAC}',NULL,'unassigned');
  `)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('regression — only the seeded global card (mig 0004)', () => {
  it('costing output is unchanged: exact pre-0050 numbers, pinned card id + version', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_REG, [
        { tokens: 1_000_000, tokenType: 'input', model: 'claude-sonnet-4-7', tsEvent: '2026-05-10T10:00:00Z' },
        { tokens: 500_000, tokenType: 'output', model: 'claude-sonnet-4-7', tsEvent: '2026-05-10T10:00:01Z' },
      ]),
      { sessionIds: [INST_REG] },
    )
    expect(res.attributionRowsWritten).toBe(2)
    expect(res.spansSkippedNoRateCard).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 2, carrier: 0, skipped: 0 })

    const input = await cardOf(INST_REG, '2026-05-10T10:00:00Z')
    expect(input.cost_usd).toBe('3.000000')
    expect(input.rate_card_id).toBe(GLOBAL_CARD)
    expect(input.rate_card_version).toBe(1)
    const output = await cardOf(INST_REG, '2026-05-10T10:00:01Z')
    expect(output.cost_usd).toBe('7.500000')
    expect(output.rate_card_id).toBe(GLOBAL_CARD)
    expect(output.rate_card_version).toBe(1)
  })

  it('temporal: an event OUTSIDE the seeded card\'s effective range does NOT use it (skipped, not priced)', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_EMEA, [
        { tokens: 999, tokenType: 'input', model: 'claude-sonnet-4-7', tsEvent: '2025-12-15T10:00:00Z' },
      ]),
      { sessionIds: [INST_EMEA] },
    )
    expect(res.spansSkippedNoRateCard).toBe(1)
    expect(res.attributionRowsWritten).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 0, carrier: 0, skipped: 1 })
  })

  it('the SAME out-of-range event is NOT skipped once the provider reports a cost — carrier fallback', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_EMEA, [
        {
          tokens: 999,
          tokenType: 'output',
          model: 'claude-sonnet-4-7',
          tsEvent: '2025-12-15T10:05:00Z',
          sourceRunId: 'req_no_card',
          lawCostUsd: 0.004_2,
        },
      ]),
      { sessionIds: [INST_EMEA] },
    )
    expect(res.attributionRowsWritten).toBe(1)
    expect(res.spansSkippedNoRateCard).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 0, carrier: 1, skipped: 0 })

    const [carried] = await t.client<
      { cost_usd: string; cost_basis: string; rate_card_id: string | null }[]
    >`
      SELECT cost_usd::text AS cost_usd, cost_basis, rate_card_id::text AS rate_card_id
      FROM attribution_record
      WHERE instance_id = ${INST_EMEA}::uuid AND source_run_id = 'req_no_card'`
    expect(carried!.cost_usd).toBe('0.004200')
    expect(carried!.cost_basis).toBe('provider-reported')
    expect(carried!.rate_card_id).toBeNull()
  })
})

describe('scope + temporal — region cards alongside the global card (mig 0050)', () => {
  beforeAll(async () => {
    // implemented (resolveRateCard excludes cou_id IS NOT NULL). TODO(#806)
    await t.client.unsafe(`
      INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id, cou_id) VALUES
        ('${APAC_OLD}','anthropic:claude-code','[2026-01-01, 2026-06-01)'::tstzrange,'list',
         '{"source":"test"}'::jsonb, 2, '${APAC}', NULL),
        ('${APAC_CUR}','anthropic:claude-code','[2026-06-01, 2026-07-01)'::tstzrange,'list',
         '{"source":"test"}'::jsonb, 1, '${APAC}', NULL),
        ('${APAC_COU}','anthropic:claude-code','[2026-06-01, 2026-07-01)'::tstzrange,'list',
         '{"source":"test"}'::jsonb, 99, '${APAC}', '${OU_APAC}');
      INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes) VALUES
        ('${APAC_OLD}', 'input', 1000000, 10.00, NULL, 'APAC old period'),
        ('${APAC_CUR}', 'input', 1000000, 20.00, NULL, 'APAC current period'),
        -- Second unit on the current APAC card so the SLICE ratio it implies
        -- (1:3) is distinguishable from the global card's (1:5).
        ('${APAC_CUR}', 'output', 1000000, 60.00, NULL, 'APAC current period'),
        ('${APAC_COU}', 'input', 1000000, 50.00, NULL, 'CoU-scoped — must not be selected yet');
    `)
  }, 30_000)

  it('temporal: an event inside the OLD period uses the old card', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_APAC, [
        { tokens: 1_000_000, tokenType: 'input', model: 'claude-sonnet-4-7', tsEvent: '2026-05-15T10:00:00Z' },
      ]),
      { sessionIds: [INST_APAC] },
    )
    expect(res.attributionRowsWritten).toBe(1)
    const row = await cardOf(INST_APAC, '2026-05-15T10:00:00Z')
    expect(row.rate_card_id).toBe(APAC_OLD)
    expect(row.rate_card_version).toBe(2)
    expect(row.cost_usd).toBe('10.000000')
  })

  it('temporal: the CURRENT period\'s card wins even though its version is LOWER (effective beats version)', async () => {
    // ts) is EXCLUDED: the cou tier is not built in resolveRateCard. TODO(#806)
    const res = await runReadJoiner(
      t.db,
      reader(INST_APAC, [
        { tokens: 1_000_000, tokenType: 'input', model: 'claude-sonnet-4-7', tsEvent: '2026-06-05T10:00:00Z' },
      ]),
      { sessionIds: [INST_APAC] },
    )
    expect(res.attributionRowsWritten).toBe(1)
    const row = await cardOf(INST_APAC, '2026-06-05T10:00:00Z')
    expect(row.rate_card_id).toBe(APAC_CUR)
    expect(row.rate_card_version).toBe(1)
    expect(row.cost_usd).toBe('20.000000')
  })

  it('scope: an event from ANOTHER region falls through to the global card', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_EMEA, [
        { tokens: 1_000_000, tokenType: 'input', model: 'claude-sonnet-4-7', tsEvent: '2026-06-05T10:00:00Z' },
      ]),
      { sessionIds: [INST_EMEA] },
    )
    expect(res.attributionRowsWritten).toBe(1)
    const row = await cardOf(INST_EMEA, '2026-06-05T10:00:00Z')
    expect(row.rate_card_id).toBe(GLOBAL_CARD)
    expect(row.cost_usd).toBe('3.000000')
  })

  it('temporal fallback: after the region cards\' periods end, the region\'s events use the global card again', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_APAC, [
        { tokens: 1_000_000, tokenType: 'input', model: 'claude-sonnet-4-7', tsEvent: '2026-08-15T10:00:00Z' },
      ]),
      { sessionIds: [INST_APAC] },
    )
    expect(res.attributionRowsWritten).toBe(1)
    const row = await cardOf(INST_APAC, '2026-08-15T10:00:00Z')
    expect(row.rate_card_id).toBe(GLOBAL_CARD)
    expect(row.cost_usd).toBe('3.000000')
  })

  it('with a provider cost, the SELECTED card still decides the slice — but not the amount', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_SLICE, [
        {
          tokens: 1_000_000,
          tokenType: 'input',
          model: 'claude-sonnet-4-7',
          tsEvent: '2026-06-20T10:00:00Z',
          sourceRunId: 'req_apac_slice',
          lawCostUsd: 0.12,
        },
        {
          tokens: 1_000_000,
          tokenType: 'output',
          model: 'claude-sonnet-4-7',
          tsEvent: '2026-06-20T10:00:00Z',
          sourceRunId: 'req_apac_slice',
          lawCostUsd: 0.12,
        },
      ]),
      { sessionIds: [INST_SLICE] },
    )
    expect(res.attributionRowsWritten).toBe(2)
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })

    const rows = await t.client<
      { token_type: string; cost_usd: string; rate_card_id: string | null; cost_basis: string }[]
    >`
      SELECT token_type, cost_usd::text AS cost_usd, rate_card_id::text AS rate_card_id, cost_basis
      FROM attribution_record
      WHERE instance_id = ${INST_SLICE}::uuid AND source_run_id = 'req_apac_slice'
      ORDER BY token_type`
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['input', '0.030000'], // 1/4 of $0.12 — the APAC ratio, not the global 1/6
      ['output', '0.090000'],
    ])
    for (const r of rows) {
      expect(r.rate_card_id).toBeNull()
      expect(r.cost_basis).toBe('provider-reported')
    }
    const [total] = await t.client<{ total: string }[]>`
      SELECT SUM(cost_usd)::text AS total FROM attribution_record
      WHERE instance_id = ${INST_SLICE}::uuid AND source_run_id = 'req_apac_slice'`
    expect(total!.total).toBe('0.120000')
  })

  it('CHECK: a CoU-scoped card without a region is rejected (strict scope ladder)', async () => {
    await expect(
      t.client.unsafe(`
        INSERT INTO rate_card (scope_key, effective, basis, provenance, version, region_id, cou_id)
        VALUES ('anthropic:claude-code','[2026-07-01, 2026-08-01)'::tstzrange,'list','{}'::jsonb,1,NULL,'${OU_APAC}')
      `),
    ).rejects.toThrow(/rate_card_cou_requires_region/)
  })

  it('EXCLUDE: two overlapping cards in the SAME tier are still rejected (0001 invariant preserved per tier)', async () => {
    await expect(
      t.client.unsafe(`
        INSERT INTO rate_card (scope_key, effective, basis, provenance, version)
        VALUES ('anthropic:claude-code','[2026-06-01, 2026-07-01)'::tstzrange,'list','{}'::jsonb,7)
      `),
    ).rejects.toThrow(/rate_card_scope_key_effective_excl/)
  })
})
