// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import {
  WATERMARK_LOOKBACK_MS,
  type TelemetryReader,
  type UsageRecord,
} from '../../../server/azure/reader'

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

const reader = (sid: string, recs: UsageRecord[]) =>
  new StubReader(new Map([[sid, recs]])) as unknown as TelemetryReader

const APAC = '11111111-1111-1111-1111-111111111111'
const OU = '22222222-2222-2222-2222-222222222222'
const TEAM = '33333333-3333-3333-3333-333333333333'
const INST_SLICE = '80000000-0000-4000-8000-000000000001'
const INST_RESIDUE = '80000000-0000-4000-8000-000000000002'
const INST_FALLBACK = '80000000-0000-4000-8000-000000000003'
const INST_UNKNOWN_TYPE = '80000000-0000-4000-8000-000000000004'
const INST_NO_CARD = '80000000-0000-4000-8000-000000000005'
const INST_GUARD = '80000000-0000-4000-8000-000000000006'
const INST_ROLLBACK = '80000000-0000-4000-8000-000000000007'
const INST_OVERSIZE = '80000000-0000-4000-8000-000000000008'
const INST_DUP = '80000000-0000-4000-8000-000000000009'
const INST_ORDER_A = '0000000a-0000-4000-8000-00000000d1a1'
const INST_ORDER_B = '0000000a-0000-4000-8000-00000000d1b2'
const INST_COPILOT = '80000000-0000-4000-8000-00000000000a'
const EDIT_REGION = '11111111-1111-1111-1111-111111111112'
const EDIT_OU = '22222222-2222-2222-2222-222222222223'
const EDIT_CARD = 'a1000000-0000-4000-8000-000000000001'
const INST_EDIT = '80000000-0000-4000-8000-00000000000b'

const GLOBAL_CARD = '90000000-0000-4000-8000-000000000001'

function span(
  opts: {
    tsEvent: string
    sourceRunId: string
    model?: string
    lawCostUsd?: number
    claudeSessionId?: string
  },
  rows: ReadonlyArray<readonly [string, number]>,
): UsageRecord[] {
  return rows.map(([tokenType, tokens]) => ({
    tokens,
    tokenType,
    model: opts.model ?? 'claude-sonnet-4-7',
    tsEvent: opts.tsEvent,
    sourceRunId: opts.sourceRunId,
    ...(opts.claudeSessionId ? { claudeSessionId: opts.claudeSessionId } : {}),
    ...(opts.lawCostUsd === undefined ? {} : { lawCostUsd: opts.lawCostUsd }),
  }))
}

const rowsOf = (inst: string, runId: string) =>
  t.client<
    {
      token_type: string
      cost_usd: string
      cost_basis: string
      rate_card_id: string | null
      rate_card_version: number | null
    }[]
  >`
    SELECT token_type, cost_usd::text AS cost_usd, cost_basis,
           rate_card_id::text AS rate_card_id, rate_card_version
    FROM attribution_record
    WHERE instance_id = ${inst}::uuid AND source_run_id = ${runId}
    ORDER BY token_type`

const totalOf = async (inst: string, runId: string) => {
  const [r] = await t.client<{ total: string }[]>`
    SELECT SUM(cost_usd)::text AS total FROM attribution_record
    WHERE instance_id = ${inst}::uuid AND source_run_id = ${runId}`
  return r!.total
}

beforeAll(async () => {
  t = await startTestDb()
  const instances = [
    [INST_SLICE, 'hSlice', 'claude-code', APAC, OU],
    [INST_RESIDUE, 'hResidue', 'claude-code', APAC, OU],
    [INST_FALLBACK, 'hFallback', 'claude-code', APAC, OU],
    [INST_UNKNOWN_TYPE, 'hUnknownType', 'claude-code', APAC, OU],
    [INST_NO_CARD, 'hNoCard', 'claude-code', APAC, OU],
    [INST_GUARD, 'hGuard', 'claude-code', APAC, OU],
    [INST_ROLLBACK, 'hRollback', 'claude-code', APAC, OU],
    [INST_OVERSIZE, 'hOversize', 'claude-code', APAC, OU],
    [INST_DUP, 'hDup', 'claude-code', APAC, OU],
    [INST_ORDER_A, 'hOrdA', 'claude-code', APAC, OU],
    [INST_ORDER_B, 'hOrdB', 'claude-code', APAC, OU],
    [INST_COPILOT, 'hCopilot', 'copilot-cli', APAC, OU],
    [INST_EDIT, 'hEdit', 'claude-code', EDIT_REGION, EDIT_OU],
  ] as const
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES
      ('${APAC}','apac','APAC'),
      ('${EDIT_REGION}','edit','Rate-line-edit region');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type) VALUES
      ('${OU}','${APAC}','apac.services'::ltree,'apac-svcs','APAC Services','bu'),
      ('${EDIT_OU}','${EDIT_REGION}','edit.services'::ltree,'edit-svcs','Edit Services','bu');
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES ('${TEAM}','oid','dev@i.com','${APAC}','${OU}');
    -- A region-scoped card so the rate-line EDIT below cannot disturb the
    -- seeded global card every other test in this file prices against
    -- (region tier > global tier, mig 0050). Same shape as the seed:
    -- input $3/1M, output $15/1M, cache-read $0.30/1M, wildcard model.
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id, cou_id)
    VALUES ('${EDIT_CARD}','anthropic:claude-code','[2026-01-01, 2099-01-01)'::tstzrange,'list',
            '{"source":"test"}'::jsonb, 1, '${EDIT_REGION}', NULL);
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model) VALUES
      ('${EDIT_CARD}', 'input', 1000000, 3.00, NULL),
      ('${EDIT_CARD}', 'output', 1000000, 15.00, NULL),
      ('${EDIT_CARD}', 'cache-read', 1000000, 0.30, NULL);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
       tool, session_token_hash, ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id,
       attestation_state)
    VALUES
      ${instances
        .map(
          ([id, h, tool, region, ou]) =>
            `('${id}','oid','dev@i.com','${TEAM}',NULL,NULL,'${tool}','${h}',
              '2026-05-10T09:00:00Z','2026-05-10T11:00:00Z','${region}','${ou}',NULL,'unassigned')`,
        )
        .join(',\n      ')};
  `)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('rung 1 — the provider priced it', () => {
  it('rows sum EXACTLY to the provider figure, cost_basis=provider-reported, rate card NOT pinned', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_SLICE,
        span({ tsEvent: '2026-05-10T10:00:00Z', sourceRunId: 'req_slice', lawCostUsd: 0.036 }, [
          ['input', 1_000_000],
          ['output', 200_000],
          ['cache-read', 5_000_000],
          ['cache-write', 400_000],
        ]),
      ),
      { sessionIds: [INST_SLICE] },
    )
    expect(res.attributionRowsWritten).toBe(4)
    expect(res.spansSkippedNoRateCard).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })

    const rows = await rowsOf(INST_SLICE, 'req_slice')
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['cache-read', '0.006000'],
      ['cache-write', '0.006000'],
      ['input', '0.012000'],
      ['output', '0.012000'],
    ])
    expect(await totalOf(INST_SLICE, 'req_slice')).toBe('0.036000')
    for (const r of rows) {
      expect(r.cost_basis).toBe('provider-reported')
      expect(r.rate_card_id).toBeNull()
      expect(r.rate_card_version).toBeNull()
    }
  })

  it('MAX per span, never SUM — the figure duplicated on 4 rows is counted ONCE', async () => {
    expect(await totalOf(INST_SLICE, 'req_slice')).toBe('0.036000')
    const [drift] = await t.client<{ law_cost_usd: string }[]>`
      SELECT law_cost_usd::text AS law_cost_usd
      FROM v_cost_drift
      WHERE instance_id = ${INST_SLICE}::uuid AND span_key = 'req_slice'`
    expect(Number(drift!.law_cost_usd)).toBeCloseTo(0.036, 9)
  })

  it('persists the displaced rate-card estimate PER ROW as metadata.rate_card_cost_usd', async () => {
    //
    const rows = await t.client<{ token_type: string; est: string | null }[]>`
      SELECT token_type, metadata->>'rate_card_cost_usd' AS est
      FROM attribution_record
      WHERE instance_id = ${INST_SLICE}::uuid AND source_run_id = 'req_slice'
      ORDER BY token_type`
    expect(rows.map((r) => [r.token_type, r.est])).toEqual([
      ['cache-read', '1.500000'],
      ['cache-write', '1.500000'],
      ['input', '3.000000'],
      ['output', '3.000000'],
    ])
    const [est] = await t.client<{ total: string }[]>`
      SELECT SUM((metadata->>'rate_card_cost_usd')::numeric)::text AS total
      FROM attribution_record
      WHERE instance_id = ${INST_SLICE}::uuid AND source_run_id = 'req_slice'`
    expect(est!.total).toBe('9.000000')
  })

  it('END-TO-END SEAM: the drift view reads what the joiner wrote, un-multiplied', async () => {
    const [d] = await t.client<{
      rate_card_cost_usd: string
      law_cost_usd: string
      drift_usd: string
      booked_cost_usd: string
      priced_by: string
    }[]>`
      SELECT rate_card_cost_usd::text AS rate_card_cost_usd,
             law_cost_usd::text       AS law_cost_usd,
             drift_usd::text          AS drift_usd,
             booked_cost_usd::text    AS booked_cost_usd,
             priced_by
        FROM v_cost_drift
       WHERE instance_id = ${INST_SLICE}::uuid AND span_key = 'req_slice'`

    expect(d, 'a provider-priced span must still appear in the drift view').toBeTruthy()
    expect(Number(d!.rate_card_cost_usd)).toBeCloseTo(9.0, 9)
    expect(Number(d!.law_cost_usd)).toBeCloseTo(0.036, 9)
    expect(Number(d!.drift_usd)).toBeCloseTo(9.0 - 0.036, 9)
    expect(Number(d!.booked_cost_usd)).toBeCloseTo(0.036, 9)
    expect(d!.priced_by).toBe('provider')
  })

})

describe('rung 2 — the provider gave us nothing', () => {
  it('falls back to the rate card, keeps cost_basis=estimated + the pinned card, and is COUNTED', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_FALLBACK,
        span({ tsEvent: '2026-05-10T10:02:00Z', sourceRunId: 'req_fallback' }, [
          ['input', 1_000_000],
          ['output', 1_000_000],
        ]),
      ),
      { sessionIds: [INST_FALLBACK] },
    )
    expect(res.attributionRowsWritten).toBe(2)
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 1, carrier: 0, skipped: 0 })

    const rows = await rowsOf(INST_FALLBACK, 'req_fallback')
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['input', '3.000000'],
      ['output', '15.000000'],
    ])
    for (const r of rows) {
      expect(r.cost_basis).toBe('estimated')
      expect(r.rate_card_id).toBe(GLOBAL_CARD)
      expect(r.rate_card_version).toBe(1)
    }
  })

  it('a rate-card-priced row carries NO estimate key — cost_usd already IS the estimate', async () => {
    const rows = await t.client<{ est: string | null; rate_card_id: string | null }[]>`
      SELECT metadata->>'rate_card_cost_usd' AS est, rate_card_id::text AS rate_card_id
      FROM attribution_record
      WHERE instance_id = ${INST_FALLBACK}::uuid AND source_run_id = 'req_fallback'`
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      expect(r.est).toBeNull()
      expect(r.rate_card_id).not.toBeNull()
    }
  })

  it('zero and negative provider costs take the same fallback (the ONLY guard)', async () => {
    for (const [runId, lawCostUsd, ts] of [
      ['req_zero', 0, '2026-05-10T10:03:00Z'],
      ['req_negative', -1.25, '2026-05-10T10:04:00Z'],
    ] as const) {
      const res = await runReadJoiner(
        t.db,
        reader(INST_GUARD, span({ tsEvent: ts, sourceRunId: runId, lawCostUsd }, [['input', 1_000_000]])),
        { sessionIds: [INST_GUARD] },
      )
      expect(res.costingRungs).toEqual({ provider: 0, rateCard: 1, carrier: 0, skipped: 0 })
      const rows = await rowsOf(INST_GUARD, runId)
      expect(rows[0]!.cost_usd).toBe('3.000000')
      expect(rows[0]!.cost_basis).toBe('estimated')
      expect(rows[0]!.rate_card_id).toBe(GLOBAL_CARD)
    }
  })

  it('an implausibly LARGE provider cost is recorded, not rejected', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_GUARD,
        span({ tsEvent: '2026-05-10T10:05:00Z', sourceRunId: 'req_huge', lawCostUsd: 12_345.6789 }, [
          ['input', 1_000],
        ]),
      ),
      { sessionIds: [INST_GUARD] },
    )
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })
    const rows = await rowsOf(INST_GUARD, 'req_huge')
    expect(rows[0]!.cost_usd).toBe('12345.678900')
    expect(rows[0]!.cost_basis).toBe('provider-reported')
  })
})

describe('the single-carrier fallback — never drop the span', () => {
  it('an UNKNOWN token type is CARRIED, not dropped and not mis-slotted', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_UNKNOWN_TYPE,
        span({ tsEvent: '2026-05-10T10:06:00Z', sourceRunId: 'req_reasoning', lawCostUsd: 0.5 }, [
          ['input', 1_000_000],
          ['output', 200_000],
          ['reasoning', 50_000],
        ]),
      ),
      { sessionIds: [INST_UNKNOWN_TYPE] },
    )
    expect(res.attributionRowsWritten).toBe(3)
    expect(res.spansSkippedNoRateCard).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 0, carrier: 1, skipped: 0 })

    const rows = await rowsOf(INST_UNKNOWN_TYPE, 'req_reasoning')
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['input', '0.500000'],
      ['output', '0.000000'],
      ['reasoning', '0.000000'],
    ])
    expect(await totalOf(INST_UNKNOWN_TYPE, 'req_reasoning')).toBe('0.500000')
    for (const r of rows) {
      expect(r.cost_basis).toBe('provider-reported')
      expect(r.rate_card_id).toBeNull()
    }

    const [tokens] = await t.client<{ tokens: string }[]>`
      SELECT tokens::text AS tokens FROM attribution_record
      WHERE instance_id = ${INST_UNKNOWN_TYPE}::uuid AND token_type = 'reasoning'`
    expect(tokens!.tokens).toBe('50000')
  })

  it('an unknown token type leaves the estimate ABSENT on that row (the view then drops the span)', async () => {
    const rows = await t.client<{ token_type: string; est: string | null }[]>`
      SELECT token_type, metadata->>'rate_card_cost_usd' AS est
      FROM attribution_record
      WHERE instance_id = ${INST_UNKNOWN_TYPE}::uuid AND source_run_id = 'req_reasoning'
      ORDER BY token_type`
    expect(rows.map((r) => [r.token_type, r.est])).toEqual([
      ['input', '3.000000'],
      ['output', '3.000000'],
      ['reasoning', null], // no rate line exists for it — nothing to record
    ])
  })

  it('re-running the joiner is idempotent and does not re-cost the span', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_SLICE,
        span({ tsEvent: '2026-05-10T10:00:00Z', sourceRunId: 'req_slice', lawCostUsd: 0.036 }, [
          ['input', 1_000_000],
          ['output', 200_000],
          ['cache-read', 5_000_000],
          ['cache-write', 400_000],
        ]),
      ),
      { sessionIds: [INST_SLICE] },
    )
    expect(res.attributionRowsWritten).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })
    expect(await totalOf(INST_SLICE, 'req_slice')).toBe('0.036000')
  })

  it('an indivisible total still balances: the residue goes to the largest remainders', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_RESIDUE,
        span({ tsEvent: '2026-05-10T10:01:00Z', sourceRunId: 'req_residue', lawCostUsd: 0.000_007 }, [
          ['input', 1_000_000],
          ['output', 200_000],
          ['cache-write', 800_000],
        ]),
      ),
      { sessionIds: [INST_RESIDUE] },
    )
    expect(res.attributionRowsWritten).toBe(3)
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })

    const rows = await rowsOf(INST_RESIDUE, 'req_residue')
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['cache-write', '0.000002'],
      ['input', '0.000003'],
      ['output', '0.000002'],
    ])
    expect(await totalOf(INST_RESIDUE, 'req_residue')).toBe('0.000007')
  })
  it('the carrier is the earliest PRESENT token type, not literally input', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_UNKNOWN_TYPE,
        span({ tsEvent: '2026-05-10T10:07:00Z', sourceRunId: 'req_no_input', lawCostUsd: 0.25 }, [
          ['cache-read', 900_000],
          ['output', 400],
          ['reasoning', 10],
        ]),
      ),
      { sessionIds: [INST_UNKNOWN_TYPE] },
    )
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 0, carrier: 1, skipped: 0 })
    const rows = await rowsOf(INST_UNKNOWN_TYPE, 'req_no_input')
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['cache-read', '0.000000'],
      ['output', '0.250000'],
      ['reasoning', '0.000000'],
    ])
    expect(await totalOf(INST_UNKNOWN_TYPE, 'req_no_input')).toBe('0.250000')
  })

  it('no rate card in force at all: the provider figure still lands (it no longer skips)', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_NO_CARD,
        span({ tsEvent: '2025-12-15T10:00:00Z', sourceRunId: 'req_precard', lawCostUsd: 0.0042 }, [
          ['input', 1_000],
          ['output', 500],
        ]),
      ),
      { sessionIds: [INST_NO_CARD] },
    )
    expect(res.attributionRowsWritten).toBe(2)
    expect(res.spansSkippedNoRateCard).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 0, carrier: 1, skipped: 0 })
    expect(await totalOf(INST_NO_CARD, 'req_precard')).toBe('0.004200')

    const skipped = await runReadJoiner(
      t.db,
      reader(
        INST_NO_CARD,
        span({ tsEvent: '2025-12-15T10:01:00Z', sourceRunId: 'req_precard_nocost' }, [
          ['input', 1_000],
        ]),
      ),
      { sessionIds: [INST_NO_CARD] },
    )
    expect(skipped.attributionRowsWritten).toBe(0)
    expect(skipped.spansSkippedNoRateCard).toBe(1)
    expect(skipped.costingRungs).toEqual({ provider: 0, rateCard: 0, carrier: 0, skipped: 1 })
  })
})

describe("a span's rows are ALL-OR-NOTHING", () => {
  it('a half-written span survives a RATE-LINE EDIT and still books exactly the provider figure', async () => {
    const TS = '2026-05-10T10:20:00Z'
    const first = await runReadJoiner(
      t.db,
      reader(
        INST_EDIT,
        span({ tsEvent: TS, sourceRunId: 'req_edit', lawCostUsd: 0.036 }, [
          ['input', 1_000_000], // $3.00 on the card
          ['output', 1_000_000], // $15.00 on the card  → shares 1:5
        ]),
      ),
      { sessionIds: [INST_EDIT] },
    )
    expect(first.attributionRowsWritten).toBe(2)
    expect(first.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })
    expect(await totalOf(INST_EDIT, 'req_edit')).toBe('0.036000')

    await t.client.unsafe(
      `UPDATE rate_line SET unit_cost_usd = 1.00
         WHERE rate_card_id = '${EDIT_CARD}' AND unit = 'output'`,
    )

    const second = await runReadJoiner(
      t.db,
      reader(
        INST_EDIT,
        span({ tsEvent: TS, sourceRunId: 'req_edit', lawCostUsd: 0.036 }, [
          ['input', 1_000_000],
          ['output', 1_000_000],
          ['cache-read', 5_000_000], // $1.50 on the card — the newly-arriving row
        ]),
      ),
      { sessionIds: [INST_EDIT] },
    )
    expect(second.attributionRowsWritten).toBe(1)

    const rows = await rowsOf(INST_EDIT, 'req_edit')
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['cache-read', '0.000000'],
      ['input', '0.006000'],
      ['output', '0.030000'],
    ])
    expect(await totalOf(INST_EDIT, 'req_edit')).toBe('0.036000')

    const [d] = await t.client<
      { booked_cost_usd: string; law_cost_usd: string; priced_by: string }[]
    >`
      SELECT booked_cost_usd::text AS booked_cost_usd,
             law_cost_usd::text    AS law_cost_usd,
             priced_by
        FROM v_cost_drift
       WHERE instance_id = ${INST_EDIT}::uuid AND span_key = 'req_edit'`
    expect(d!.priced_by).toBe('provider')
    expect(Number(d!.booked_cost_usd)).toBeCloseTo(0.036, 9)
    expect(Number(d!.law_cost_usd)).toBeCloseTo(0.036, 9)
    expect(Number(d!.booked_cost_usd)).toBe(Number(d!.law_cost_usd))
  })

  it('a row the DATABASE rejects rolls the WHOLE span back — no half-written span survives', async () => {
    const TS = '2026-05-10T10:21:00Z'
    const poisoned = await runReadJoiner(
      t.db,
      reader(
        INST_ROLLBACK,
        span({ tsEvent: TS, sourceRunId: 'req_rollback', lawCostUsd: 0.02 }, [
          ['input', 1_000_000],
          ['output', 1e30], // beyond bigint — Postgres rejects it
        ]),
      ),
      { sessionIds: [INST_ROLLBACK] },
    )
    expect(poisoned.errors).toBe(1)
    expect(poisoned.attributionRowsWritten).toBe(0)
    expect(await rowsOf(INST_ROLLBACK, 'req_rollback')).toEqual([])

    const retried = await runReadJoiner(
      t.db,
      reader(
        INST_ROLLBACK,
        span({ tsEvent: TS, sourceRunId: 'req_rollback', lawCostUsd: 0.02 }, [
          ['input', 1_000_000],
          ['output', 1_000_000],
        ]),
      ),
      { sessionIds: [INST_ROLLBACK] },
    )
    expect(retried.errors).toBe(0)
    expect(retried.attributionRowsWritten).toBe(2)
    expect(await totalOf(INST_ROLLBACK, 'req_rollback')).toBe('0.020000')
  })

  it('a full replay of an already-written span is still a clean no-op', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_ROLLBACK,
        span({ tsEvent: '2026-05-10T10:21:00Z', sourceRunId: 'req_rollback', lawCostUsd: 0.02 }, [
          ['input', 1_000_000],
          ['output', 1_000_000],
        ]),
      ),
      { sessionIds: [INST_ROLLBACK] },
    )
    expect(res.attributionRowsWritten).toBe(0)
    expect(res.errors).toBe(0)
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })
    expect(await totalOf(INST_ROLLBACK, 'req_rollback')).toBe('0.020000')
  })

  it('two records for the SAME (token type, model) are ONE row, and the split is not lost on the duplicate', async () => {
    const TS = '2026-05-10T10:22:00Z'
    const res = await runReadJoiner(
      t.db,
      reader(INST_DUP, [
        ...span({ tsEvent: TS, sourceRunId: 'req_dup', lawCostUsd: 0.036 }, [
          ['input', 1_000_000],
          ['output', 1_000_000],
        ]),
        ...span({ tsEvent: TS, sourceRunId: 'req_dup', lawCostUsd: 0.036 }, [['input', 900_000]]),
      ]),
      { sessionIds: [INST_DUP] },
    )
    expect(res.attributionRowsWritten).toBe(2)
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 0, carrier: 0, skipped: 0 })
    const rows = await rowsOf(INST_DUP, 'req_dup')
    expect(rows.map((r) => r.token_type)).toEqual(['input', 'output'])
    expect(await totalOf(INST_DUP, 'req_dup')).toBe('0.036000')
  })

  it('the SURVIVING duplicate is deterministic — arrival order cannot change what is booked', async () => {
    const TS = '2026-05-10T10:24:00Z'
    const seen: { tokens: string; cost: string }[] = []

    for (const [inst, first, second] of [
      [INST_ORDER_A, 1_000_000, 900_000],
      [INST_ORDER_B, 900_000, 1_000_000],
    ] as const) {
      await runReadJoiner(
        t.db,
        reader(inst, [
          ...span({ tsEvent: TS, sourceRunId: 'req_order', lawCostUsd: 0.036 }, [['input', first]]),
          ...span({ tsEvent: TS, sourceRunId: 'req_order', lawCostUsd: 0.036 }, [['input', second]]),
        ]),
        { sessionIds: [inst] },
      )
      const [row] = await t.client<{ tokens: string; cost: string }[]>`
        SELECT tokens::text AS tokens, cost_usd::text AS cost
          FROM attribution_record
         WHERE instance_id = ${inst}::uuid AND source_run_id = 'req_order'`
      seen.push(row!)
    }

    expect(seen[0]).toEqual(seen[1])
    expect(seen[0]!.tokens).toBe('1000000')
    expect(seen[0]!.cost).toBe('0.036000')
  })
})

describe('a provider figure the numeric(14,6) column cannot store', () => {
  it('falls to the rate card and ALERTS instead of throwing at the INSERT', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_OVERSIZE, [
        ...span({ tsEvent: '2026-05-10T10:30:00Z', sourceRunId: 'req_oversize', lawCostUsd: 1e9 }, [
          ['input', 1_000_000],
        ]),
        ...span({ tsEvent: '2026-05-10T10:31:00Z', sourceRunId: 'req_healthy', lawCostUsd: 0.01 }, [
          ['input', 1_000_000],
        ]),
        ...span({ tsEvent: '2026-05-10T10:32:00Z', sourceRunId: 'req_ceiling', lawCostUsd: 99_999_999.999999 }, [
          ['input', 1_000_000],
        ]),
      ]),
      { sessionIds: [INST_OVERSIZE] },
    )
    expect(res.errors).toBe(0)
    expect(res.attributionRowsWritten).toBe(3)
    expect(res.costingRungs).toEqual({ provider: 2, rateCard: 1, carrier: 0, skipped: 0 })

    const oversize = await rowsOf(INST_OVERSIZE, 'req_oversize')
    expect(oversize[0]!.cost_usd).toBe('3.000000')
    expect(oversize[0]!.cost_basis).toBe('estimated')
    expect(oversize[0]!.rate_card_id).toBe(GLOBAL_CARD)

    expect(await totalOf(INST_OVERSIZE, 'req_healthy')).toBe('0.010000')
    expect(await totalOf(INST_OVERSIZE, 'req_ceiling')).toBe('99999999.999999')
  })

  it('re-running does NOT re-fail — the session keeps attributing on every tick', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(
        INST_OVERSIZE,
        span({ tsEvent: '2026-05-10T10:30:00Z', sourceRunId: 'req_oversize', lawCostUsd: 1e9 }, [
          ['input', 1_000_000],
        ]),
      ),
      { sessionIds: [INST_OVERSIZE] },
    )
    expect(res.errors).toBe(0)
    expect(res.attributionRowsWritten).toBe(0)
    expect(await totalOf(INST_OVERSIZE, 'req_oversize')).toBe('3.000000')
  })
})

describe('the Copilot lane is untouched', () => {
  const copilotSpan = (tokenType: string, tokens: number) => ({
    tokens,
    tokenType,
    model: 'gpt-5',
    tsEvent: '2026-05-10T10:40:00Z',
    sourceRunId: 'req_cop',
    nanoAiu: 9_111_525_000,
  })

  it('prices the span ONCE on the deterministic carrier, from nano_aiu, with no card pinned', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_COPILOT, [copilotSpan('output', 1_000), copilotSpan('input', 5_000)]),
      { sessionIds: [INST_COPILOT] },
    )
    expect(res.attributionRowsWritten).toBe(2)
    expect(res.costingRungs).toEqual({ provider: 0, rateCard: 0, carrier: 0, skipped: 0 })

    const rows = await rowsOf(INST_COPILOT, 'req_cop')
    expect(rows.map((r) => [r.token_type, r.cost_usd])).toEqual([
      ['input', '0.091115'], // 9.111525 credits x $0.01
      ['output', '0.000000'],
    ])
    for (const r of rows) {
      expect(r.rate_card_id).toBeNull()
      expect(r.cost_basis).toBe('telemetry-only')
    }
    expect(await totalOf(INST_COPILOT, 'req_cop')).toBe('0.091115')

    const credits = await t.client<{ token_type: string; credit_qty: string | null }[]>`
      SELECT token_type, credit_qty::text AS credit_qty FROM attribution_record
      WHERE instance_id = ${INST_COPILOT}::uuid AND source_run_id = 'req_cop'
      ORDER BY token_type`
    expect(credits.map((c) => [c.token_type, c.credit_qty])).toEqual([
      ['input', '9.111525'],
      ['output', '0.000000'],
    ])
  })

  it('a replay is a clean no-op and never carries the cost a second time', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_COPILOT, [copilotSpan('input', 5_000), copilotSpan('output', 1_000)]),
      { sessionIds: [INST_COPILOT] },
    )
    expect(res.attributionRowsWritten).toBe(0)
    expect(await totalOf(INST_COPILOT, 'req_cop')).toBe('0.091115')
  })
})

describe('mixed traffic in one tick', () => {
  it('the rung tally partitions the spans it considered', async () => {
    const res = await runReadJoiner(
      t.db,
      reader(INST_NO_CARD, [
        ...span({ tsEvent: '2026-05-10T10:10:00Z', sourceRunId: 'req_mix_provider', lawCostUsd: 0.02 }, [
          ['input', 1_000_000],
          ['output', 1_000_000],
        ]),
        ...span({ tsEvent: '2026-05-10T10:11:00Z', sourceRunId: 'req_mix_ratecard' }, [
          ['input', 1_000_000],
        ]),
        ...span({ tsEvent: '2026-05-10T10:12:00Z', sourceRunId: 'req_mix_carrier', lawCostUsd: 0.01 }, [
          ['reasoning', 10],
        ]),
      ]),
      { sessionIds: [INST_NO_CARD] },
    )
    expect(res.costingRungs).toEqual({ provider: 1, rateCard: 1, carrier: 1, skipped: 0 })
    expect(res.attributionRowsWritten).toBe(4)
    const sliced = await rowsOf(INST_NO_CARD, 'req_mix_provider')
    expect(sliced.map((r) => r.cost_usd)).toEqual(['0.003333', '0.016667'])
    expect(await totalOf(INST_NO_CARD, 'req_mix_provider')).toBe('0.020000')
    expect(await totalOf(INST_NO_CARD, 'req_mix_carrier')).toBe('0.010000')
    expect(await totalOf(INST_NO_CARD, 'req_mix_ratecard')).toBe('3.000000')
  })
})
