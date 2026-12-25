import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { WATERMARK_LOOKBACK_MS, type TelemetryReader, type UsageRecord } from '../../../server/azure/reader'

let t: TestDb

class StubReader {
  constructor(public readonly map: Map<string, UsageRecord[]>) {}
  async getSessionUsage(sessionId: string, sinceTsEvent?: Date): Promise<UsageRecord[]> {
    const all = this.map.get(sessionId) ?? []
    if (!sinceTsEvent) return all
    const cutoff = sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS
    return all.filter((u) => new Date(u.tsEvent).getTime() > cutoff)
  }
}

const INSTANCE = 'aaaa1045-0000-0000-0000-000000000001'
const CONV = 'conv-granularity-1'

const SPAN_TS = '2026-05-24T09:10:00Z'
const LAW_COST = 0.0123
const fullSpan: UsageRecord[] = (
  [
    ['input', 1000],
    ['output', 200],
    ['cache-read', 50000],
    ['cache-write', 4000],
  ] as const
).map(([tokenType, tokens]) => ({
  tokens,
  tokenType,
  model: 'claude-fable-5',
  tsEvent: SPAN_TS,
  sourceRunId: 'req_gran_1',
  claudeSessionId: CONV,
  projectCodeHash: 'h-gran',
  querySource: 'main',
  lawCostUsd: LAW_COST,
}))

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES
      ('11111111-1111-1111-1111-111111111111', 'apac', 'APAC');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
      VALUES ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111',
              'apac.services'::ltree, 'apac-svcs', 'APAC Services', 'bu');
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES ('33333333-3333-3333-3333-333333333333', 'oid', 'dev@i.com',
              '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES ('44444444-4444-4444-4444-444444444444', 'GRA-NUL', 'h-gran', 'Granularity Test',
              'billable', '11111111-1111-1111-1111-111111111111',
              '22222222-2222-2222-2222-222222222222');
    INSERT INTO project_assignment (project_id, teammate_id, effective)
      VALUES ('44444444-4444-4444-4444-444444444444', '33333333-3333-3333-3333-333333333333',
              '[2026-01-01, 2099-01-01)'::tstzrange);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, project_code_hash,
       raw_project_code, tool, session_token_hash, ts_start, ts_actual_end,
       region_id, org_unit_id, cost_owning_unit_id)
    VALUES
      ('${INSTANCE}', 'oid', 'dev@i.com',
       '33333333-3333-3333-3333-333333333333', 'h-gran', 'GRA-NUL',
       'claude-code', 'hashG', '2026-05-24 09:00:00+00', '2026-05-24 09:30:00+00',
       '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222',
       '22222222-2222-2222-2222-222222222222');
  `)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('runReadJoiner — mig 0045 granularity capture', () => {
  it('writes query_source and metadata.law_cost_usd on every row of the span', async () => {
    const reader = new StubReader(new Map([[INSTANCE, fullSpan]])) as unknown as TelemetryReader
    const result = await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
    expect(result.attributionRowsWritten).toBe(4)
    expect(result.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })

    const rows = await t.client<
      { token_type: string; query_source: string | null; law_cost: string | null }[]
    >`
      SELECT token_type, query_source, metadata->>'law_cost_usd' AS law_cost
      FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid
      ORDER BY token_type
    `
    expect(rows).toHaveLength(4)
    for (const r of rows) {
      expect(r.query_source).toBe('main')
      expect(Number(r.law_cost)).toBeCloseTo(LAW_COST, 9)
    }
  })

  it('re-run is idempotent — granularity fields do not perturb the dedup key', async () => {
    const reader = new StubReader(new Map([[INSTANCE, fullSpan]])) as unknown as TelemetryReader
    const result = await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
    expect(result.attributionRowsWritten).toBe(0)
  })

  it('the span total is the PROVIDER figure, exactly — sliced across the 4 rows, never 4× it', async () => {
    const [sum] = await t.client<{ total: string }[]>`
      SELECT SUM(cost_usd)::text AS total FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = 'req_gran_1'
    `
    expect(sum!.total).toBe(LAW_COST.toFixed(6))

    const rows = await t.client<
      { cost_basis: string; rate_card_id: string | null; rate_card_version: number | null }[]
    >`
      SELECT cost_basis, rate_card_id::text AS rate_card_id, rate_card_version
      FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = 'req_gran_1'
    `
    expect(rows).toHaveLength(4)
    for (const r of rows) {
      expect(r.cost_basis).toBe('provider-reported')
      expect(r.rate_card_id).toBeNull()
      expect(r.rate_card_version).toBeNull()
    }
  })

  it('never 1-4× the law cost: it appears ONCE per span (MAX), not once per token-type row', async () => {
    const drift = await t.client<{ span_key: string; model: string; law_cost_usd: string }[]>`
      SELECT span_key, model, law_cost_usd
      FROM v_cost_drift
      WHERE instance_id = ${INSTANCE}::uuid AND span_key = 'req_gran_1'
    `
    expect(drift).toHaveLength(1)
    expect(drift[0]!.model).toBe('claude-fable-5')
    expect(Number(drift[0]!.law_cost_usd)).toBeCloseTo(LAW_COST, 9)

    const [sum] = await t.client<{ total: string }[]>`
      SELECT SUM(cost_usd)::text AS total FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = 'req_gran_1'
    `
    expect(sum!.total).toBe(LAW_COST.toFixed(6))

    // NOTE the assertion that is deliberately NOT here: `rate_card_cost_usd ==
    // SUM(cost_usd)` held only while cost_usd WAS the rate-card estimate. Now
    // that the provider's figure lives there, the view (mig 0091) reads the
    // estimate from metadata.rate_card_cost_usd instead — pinned in the next
    // test. Asserting the old equality would pin a tautology.
  })

  it('the displaced rate-card estimate is persisted PER ROW as metadata.rate_card_cost_usd', async () => {
    //
    const rows = await t.client<{ token_type: string; est: string | null }[]>`
      SELECT token_type, metadata->>'rate_card_cost_usd' AS est
      FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = 'req_gran_1'
      ORDER BY token_type
    `
    expect(rows.map((r) => [r.token_type, r.est])).toEqual([
      ['cache-read', '0.050000'], //  50,000 × $1.00/1M
      ['cache-write', '0.050000'], //  4,000 × $12.50/1M
      ['input', '0.010000'], //        1,000 × $10.00/1M
      ['output', '0.010000'], //         200 × $50.00/1M
    ])
    const [est] = await t.client<{ total: string }[]>`
      SELECT SUM((metadata->>'rate_card_cost_usd')::numeric)::text AS total
      FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = 'req_gran_1'
    `
    expect(est!.total).toBe('0.120000')
    expect(Number(est!.total)).toBeGreaterThan(LAW_COST)
  })

  it('legacy records (no querySource/lawCostUsd) → NULL query_source, NULL metadata, no drift row', async () => {
    const legacy: UsageRecord[] = [
      {
        tokens: 700,
        tokenType: 'input',
        model: 'claude-sonnet-4-6',
        tsEvent: '2026-05-24T09:20:00Z',
        sourceRunId: 'req_legacy_1',
        claudeSessionId: CONV,
        projectCodeHash: 'h-gran',
      },
    ]
    const reader = new StubReader(new Map([[INSTANCE, legacy]])) as unknown as TelemetryReader
    const result = await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
    expect(result.attributionRowsWritten).toBe(1)
    expect(result.costingRungs).toEqual({ provider: 0, rateCard: 1, carrier: 0, skipped: 0 })

    const [row] = await t.client<
      { query_source: string | null; metadata: unknown; cost_basis: string; rate_card_id: string | null }[]
    >`
      SELECT query_source, metadata, cost_basis, rate_card_id::text AS rate_card_id
      FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = 'req_legacy_1'
    `
    expect(row!.query_source).toBeNull()
    expect(row!.metadata).toBeNull()
    expect(row!.cost_basis).toBe('estimated')
    expect(row!.rate_card_id).not.toBeNull()

    const drift = await t.client<{ span_key: string }[]>`
      SELECT span_key FROM v_cost_drift
      WHERE instance_id = ${INSTANCE}::uuid AND span_key = 'req_legacy_1'
    `
    expect(drift).toHaveLength(0)
  })

  it('backfill + law cost: metadata MERGES both keys (backfill flag not clobbered)', async () => {
    const backfilled: UsageRecord[] = [
      {
        tokens: 300,
        tokenType: 'output',
        model: 'claude-fable-5',
        tsEvent: '2026-05-24T09:25:00Z',
        sourceRunId: 'req_bf_1',
        claudeSessionId: CONV,
        projectCodeHash: 'h-gran',
        backfill: true,
        querySource: 'main',
        lawCostUsd: 0.002,
      },
    ]
    const reader = new StubReader(new Map([[INSTANCE, backfilled]])) as unknown as TelemetryReader
    const result = await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
    expect(result.attributionRowsWritten).toBe(1)

    const [row] = await t.client<
      {
        backfill: string | null
        law_cost: string | null
        fidelity_tier: string
        cost_basis: string
        cost_usd: string
      }[]
    >`
      SELECT metadata->>'backfill' AS backfill, metadata->>'law_cost_usd' AS law_cost,
             fidelity_tier, cost_basis, cost_usd::text AS cost_usd
      FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = 'req_bf_1'
    `
    expect(row!.backfill).toBe('true')
    expect(Number(row!.law_cost)).toBeCloseTo(0.002, 9)
    expect(row!.cost_usd).toBe('0.002000')
    expect(row!.fidelity_tier).toBe('tier-2')
    expect(row!.cost_basis).toBe('telemetry-only')
  })

  describe('a backfilled request counts once', () => {
    const rec = (over: Partial<UsageRecord>): UsageRecord[] =>
      (['input', 'output'] as const).map((tokenType) => ({
        tokens: 100, tokenType, model: 'claude-fable-5', tsEvent: '2026-05-24T10:00:00.000Z',
        sourceRunId: 'req_once', claudeSessionId: CONV, projectCodeHash: 'h-gran', ...over,
      }))
    const join = async (usage: UsageRecord[]) =>
      (await runReadJoiner(t.db, new StubReader(new Map([[INSTANCE, usage]])) as unknown as TelemetryReader, { sessionIds: [INSTANCE], deepRescan: true })).attributionRowsWritten
    const tokens = async (request: string) =>
      Number((await t.client<{ n: string }[]>`SELECT COALESCE(sum(tokens), 0)::text AS n FROM attribution_record WHERE source_run_id = ${request}`)[0]!.n)

    it('several lines of one request, as plugin 0.1.70 and older send them', async () => {
      const lines = ['10:00:00.100', '10:00:02.200', '10:00:04.300'].flatMap((at) => rec({ sourceRunId: 'req_lines', tsEvent: `2026-05-24T${at}Z`, backfill: true }))
      expect(await join(lines)).toBe(2)
      expect(await join(lines)).toBe(0)
      expect(await tokens('req_lines')).toBe(200)
    })

    it('a request that already arrived live, even when the backfill names a forked session', async () => {
      expect(await join(rec({ sourceRunId: 'req_live', tsEvent: '2026-05-24T10:00:05.000Z' }))).toBe(2)
      expect(await join(rec({ sourceRunId: 'req_live', tsEvent: '2026-05-24T10:00:03.000Z', backfill: true }))).toBe(0)
      expect(await join(rec({ sourceRunId: 'req_live', tsEvent: '2026-05-24T10:00:05.000Z', claudeSessionId: 'conv-fork', backfill: true }))).toBe(0)
      expect(await tokens('req_live')).toBe(200)
    })

    it('live and backfill read in one go: live is booked', async () => {
      const both = [...rec({ sourceRunId: 'req_both', tsEvent: '2026-05-24T10:00:03.000Z', backfill: true }), ...rec({ sourceRunId: 'req_both', tsEvent: '2026-05-24T10:00:05.000Z' })]
      expect(await join(both)).toBe(2)
      const [row] = await t.client<{ backfill: string | null }[]>`SELECT DISTINCT metadata->>'backfill' AS backfill FROM attribution_record WHERE source_run_id = 'req_both'`
      expect(row!.backfill).toBeNull()
    })

    it('a backfill from the last minutes waits, so live usage on its way is booked instead', async () => {
      const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
      expect(await join(rec({ sourceRunId: 'req_recent', tsEvent: at(5), backfill: true }))).toBe(0)
      expect(await join(rec({ sourceRunId: 'req_settled', tsEvent: at(20), backfill: true }))).toBe(2)
      expect(await join(rec({ sourceRunId: 'req_import', tsEvent: at(5), backfill: true, imported: true }))).toBe(2)
    })

    it('an old backfill that Azure stamped with its arrival time', async () => {
      expect(await join(rec({ sourceRunId: 'req_retimed', tsEvent: '2026-05-24T10:30:00.000Z' }))).toBe(2)
      expect(await join(rec({ sourceRunId: 'req_retimed', tsEvent: '2026-05-29T08:00:00.000Z', backfill: true }))).toBe(0)
    })

    it('a cache write kept for one hour costs 1.6 times the five-minute price', async () => {
      const write = (sourceRunId: string, over: Partial<UsageRecord>): UsageRecord[] => [{
        tokens: 1_000_000, tokenType: 'cache-write', model: 'claude-opus-4-8', tsEvent: '2026-05-24T10:40:00.000Z',
        sourceRunId, claudeSessionId: CONV, projectCodeHash: 'h-gran', backfill: true, ...over,
      }]
      await join([...write('req_5m', {}), ...write('req_1h', { cacheWrite1hTokens: 1_000_000 }), ...write('req_mixed', { cacheWrite1hTokens: 500_000 })])
      const rows = await t.client<{ run: string; usd: number }[]>`
        SELECT source_run_id AS run, cost_usd::float8 AS usd FROM attribution_record WHERE source_run_id IN ('req_5m', 'req_1h', 'req_mixed')`
      const usd = Object.fromEntries(rows.map((r) => [r.run, r.usd]))
      expect(usd.req_1h! / usd.req_5m!).toBeCloseTo(1.6, 6)
      expect(usd.req_mixed! / usd.req_5m!).toBeCloseTo(1.3, 6)
    })

    it('a backfill that stopped part-way is completed by the next run', async () => {
      const whole = rec({ sourceRunId: 'req_half', backfill: true })
      expect(await join(whole.slice(0, 1))).toBe(1)
      expect(await join(whole)).toBe(1)
      expect(await tokens('req_half')).toBe(200)
    })
  })
})
