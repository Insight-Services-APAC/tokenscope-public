// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { upsertActualSpendBatch, type ActualSpendAgg } from '../../../server/workers/analytics-poller'

const REGION = '9a1e0000-0000-4000-8000-0000000c0001'
const UNIT_A = '9a1e0000-0000-4000-8000-0000000c00a1'
const UNIT_B = '9a1e0000-0000-4000-8000-0000000c00b1'
const ANN = '9a1e0000-0000-4000-8000-0000000c00a2'
const BEN = '9a1e0000-0000-4000-8000-0000000c00b2'
const SOURCE = 'anthropic-analytics-api:org-batch'
const GOVERNANCE = {
  key: { providerOrgId: null, providerEnterpriseId: null },
  verdict: { exempt: false, source: 'legacy-heuristic' as const },
}

let t: TestDb

const row = (teammateId: string, date: string, costUsd: number, tool = 'claude-code'): ActualSpendAgg => ({
  teammateId,
  date,
  tool,
  inputTokens: 100,
  outputTokens: 50,
  costUsd,
  rawPayload: { fixture: date },
})

async function stored(): Promise<{ who: string; date: string; usd: string; unit: string; owner: string; pulled: string }[]> {
  return t.client`
    SELECT teammate_id::text AS who, date::text AS date, cost_usd::text AS usd,
           org_unit_id::text AS unit, cost_owning_unit_id::text AS owner, pulled_at::text AS pulled
      FROM actual_spend WHERE source = ${SOURCE} ORDER BY teammate_id, date, tool`
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'sb', 'Spend batch')`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      (${UNIT_A}::uuid, ${REGION}::uuid, 'sba', 'sba', 'Unit A', 'bu', TRUE),
      (${UNIT_B}::uuid, ${REGION}::uuid, 'sbb', 'sbb', 'Unit B', 'bu', TRUE)`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id) VALUES
      (${ANN}::uuid, 'oid-sb-a', 'a@sb.test', 'Ann', ${REGION}::uuid, ${UNIT_A}::uuid),
      (${BEN}::uuid, 'oid-sb-b', 'b@sb.test', 'Ben', ${REGION}::uuid, ${UNIT_B}::uuid)`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('upsertActualSpendBatch', () => {
  it('writes every row of a batch in one call, each stamped with its own person’s units', async () => {
    const n = await upsertActualSpendBatch(
      t.db,
      [row(BEN, '2026-10-02', 3), row(ANN, '2026-10-02', 1.25), row(ANN, '2026-10-01', 2)],
      SOURCE,
      GOVERNANCE,
    )
    expect(n).toBe(3)
    const rows = await stored()
    expect(rows.map(({ who, date, usd, unit, owner }) => ({ who, date, usd, unit, owner }))).toEqual([
      { who: ANN, date: '2026-10-01', usd: '2.000000', unit: UNIT_A, owner: UNIT_A },
      { who: ANN, date: '2026-10-02', usd: '1.250000', unit: UNIT_A, owner: UNIT_A },
      { who: BEN, date: '2026-10-02', usd: '3.000000', unit: UNIT_B, owner: UNIT_B },
    ])
  })

  it('skips unchanged rows, rewrites only the changed one, and rewrites all when asked', async () => {
    const batch = [row(ANN, '2026-10-01', 2), row(ANN, '2026-10-02', 1.25), row(BEN, '2026-10-02', 3)]
    const before = await stored()
    expect(await upsertActualSpendBatch(t.db, batch, SOURCE, GOVERNANCE)).toBe(0)
    expect((await stored()).map((r) => r.pulled)).toEqual(before.map((r) => r.pulled))

    batch[2] = row(BEN, '2026-10-02', 3.5)
    expect(await upsertActualSpendBatch(t.db, batch, SOURCE, GOVERNANCE)).toBe(1)
    expect((await stored())[2]!.usd).toBe('3.500000')

    expect(await upsertActualSpendBatch(t.db, batch, SOURCE, GOVERNANCE, { rewriteUnchanged: true })).toBe(3)
  })

  it('below the archive floor writes nothing and logs each late day once per call', async () => {
    await t.client`UPDATE provider_usage_archive_state SET archived_through = '2026-09-01'::date WHERE id = 'singleton'`
    try {
      const batch = [row(ANN, '2026-08-20', 9), row(BEN, '2026-08-20', 9), row(ANN, '2026-08-21', 9), row(ANN, '2026-09-01', 4)]
      expect(await upsertActualSpendBatch(t.db, batch, SOURCE, GOVERNANCE)).toBe(1)
      expect(await upsertActualSpendBatch(t.db, batch, SOURCE, GOVERNANCE)).toBe(0)
      const late = await t.client<{ date: string; passes: number }[]>`
        SELECT date::text AS date, passes FROM provider_usage_late_arrival WHERE source = ${SOURCE} ORDER BY date`
      expect(late).toEqual([
        { date: '2026-08-20', passes: 2 },
        { date: '2026-08-21', passes: 2 },
      ])
      expect((await stored()).filter((r) => r.date < '2026-09-01')).toEqual([])
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })

  it('splits a batch larger than one statement, writes every row, and logs a late day once per call', async () => {
    let statements = 0
    // why(invariant): counting execute calls proves the batch is set-based; a per-row loop would write the same rows in 1,001 statements.
    const counted = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === 'execute') return (...args: Parameters<typeof target.execute>) => (statements++, target.execute(...args))
        return Reflect.get(target, prop, receiver)
      },
    })
    const start = Date.UTC(2024, 0, 1)
    // why(invariant): Ann sorts before Ben, so the first late day lands in both statements and must still count once; the second is only in the later one.
    const batch = [
      row(ANN, '2023-06-01', 1, 'claude-other'),
      ...Array.from({ length: 999 }, (_, i) => row(ANN, new Date(start + i * 86_400_000).toISOString().slice(0, 10), 1, 'claude-other')),
      row(BEN, '2023-06-01', 1, 'claude-other'),
      row(BEN, '2023-06-02', 1, 'claude-other'),
    ]
    await t.client`UPDATE provider_usage_archive_state SET archived_through = '2023-12-01'::date WHERE id = 'singleton'`
    try {
      expect(await upsertActualSpendBatch(counted, batch.reverse(), SOURCE, GOVERNANCE)).toBe(999)
      expect(statements).toBe(2)
      const [{ n }] = await t.client<{ n: number }[]>`
        SELECT count(*)::int AS n FROM actual_spend WHERE source = ${SOURCE} AND tool = 'claude-other'`
      expect(n).toBe(999)
      const late = await t.client<{ date: string; passes: number }[]>`
        SELECT date::text AS date, passes FROM provider_usage_late_arrival
         WHERE source = ${SOURCE} AND date >= '2023-06-01' AND date < '2023-07-01' ORDER BY date`
      expect(late).toEqual([
        { date: '2023-06-01', passes: 1 },
        { date: '2023-06-02', passes: 1 },
      ])
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })

  it('a day the floor overtakes between statements gets this pull’s pass, even after another pull logged it', async () => {
    const day = '2023-07-10'
    let statements = 0
    // why(invariant): after the first statement the floor moves past the day and another pull logs it, the interleaving that must not swallow this pull's pass.
    const interleaved = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver)
        return async (...args: Parameters<typeof target.execute>) => {
          const out = await target.execute(...args)
          if (++statements === 1) {
            await t.client`UPDATE provider_usage_archive_state SET archived_through = '2023-12-01'::date WHERE id = 'singleton'`
            await t.client`
              INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
              VALUES (${SOURCE}, ${day}::date, 'anthropic', now(), now(), 1)`
          }
          return out
        }
      },
    })
    const start = Date.UTC(2025, 0, 1)
    const batch = [
      row(ANN, day, 1, 'claude-x'),
      ...Array.from({ length: 999 }, (_, i) => row(ANN, new Date(start + i * 86_400_000).toISOString().slice(0, 10), 1, 'claude-x')),
      row(BEN, day, 1, 'claude-x'),
    ]
    try {
      expect(await upsertActualSpendBatch(interleaved, batch, SOURCE, GOVERNANCE)).toBe(1_000)
      expect(statements).toBe(2)
      const late = await t.client<{ passes: number }[]>`
        SELECT passes FROM provider_usage_late_arrival WHERE source = ${SOURCE} AND date = ${day}::date`
      expect(late).toEqual([{ passes: 2 }])
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })
})
