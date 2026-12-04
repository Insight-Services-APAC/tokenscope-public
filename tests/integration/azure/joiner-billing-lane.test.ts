// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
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

const REGION = '11111111-0119-0000-0000-000000000001'
const OU = '22222222-0119-0000-0000-000000000001'
const DEV = '33333333-0119-0000-0000-000000000001'
const OTHER = '33333333-0119-0000-0000-000000000002'
const INSTANCE = 'aaaa0119-0000-0000-0000-000000000001'

const PRIMARY = 'dev@example.com'
const ALIAS_STORED = 'Alias@Acquired.TEST'
const ALIAS = 'alias@acquired.test'
const UNFLAGGED = 'personal@gmail.test'
const OTHERS_PRIMARY = 'other@example.com'

function span(o: {
  runId: string
  ts: string
  emittingEmail?: string
  conv?: string
  tokens?: number
  cost?: number
  organizationId?: string
}): UsageRecord {
  return {
    tokens: o.tokens ?? 1000,
    tokenType: 'output',
    model: 'claude-fable-5',
    tsEvent: o.ts,
    sourceRunId: o.runId,
    claudeSessionId: o.conv ?? `conv-${o.runId}`,
    lawCostUsd: o.cost ?? 1.5,
    ...(o.emittingEmail === undefined ? {} : { emittingEmail: o.emittingEmail }),
    ...(o.organizationId === undefined
      ? {}
      : { organizationId: o.organizationId, emittingOrgId: o.organizationId }),
  }
}

interface LedgerRow {
  source_run_id: string
  teammate_id: string
  billing_lane: string
  emitting_email: string | null
  emitting_org_id: string | null
  cost_usd: string
  tokens: string
  claude_session_id: string | null
}

async function ledger(): Promise<LedgerRow[]> {
  return t.client<LedgerRow[]>`
    SELECT source_run_id, teammate_id::text AS teammate_id, billing_lane,
           emitting_email, emitting_org_id, cost_usd::text AS cost_usd,
           tokens::text AS tokens, claude_session_id
      FROM attribution_record
     WHERE instance_id = ${INSTANCE}::uuid
     ORDER BY source_run_id`
}

async function join(records: UsageRecord[]): Promise<void> {
  const reader = new StubReader(new Map([[INSTANCE, records]])) as unknown as TelemetryReader
  await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION}', 'lane', 'Lane');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES ('${OU}', '${REGION}', 'lane'::ltree, 'lane-bu', 'Lane BU', 'bu', TRUE);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${DEV}',   'oid-lane-dev',   '${PRIMARY}',        '${REGION}', '${OU}'),
      ('${OTHER}', 'oid-lane-other', '${OTHERS_PRIMARY}', '${REGION}', '${OU}');
    -- The enterprise address set is { teammate.email } ∪ { identities flagged
    -- is_enterprise }. Both rows below are linked to DEV; only the first is
    -- flagged, so exactly one of them widens the set.
    INSERT INTO teammate_identity_map
      (teammate_id, system, identifier, identifier_kind, is_enterprise) VALUES
      ('${DEV}', 'claude-code', '${ALIAS_STORED}', 'email', TRUE),
      ('${DEV}', 'claude-code', '${UNFLAGGED}',    'email', FALSE);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, project_code_hash,
       raw_project_code, tool, session_token_hash, ts_start, ts_actual_end,
       region_id, org_unit_id, cost_owning_unit_id)
    -- project_code_hash is the DEVICE's and is NOT what attributes a record
    -- (the joiner uses the per-EVENT claim); it is present only because an
    -- 'attested' row is required to carry one. No records here claim a project,
    -- so every ledger row below is deliberately unallocated.
    VALUES ('${INSTANCE}', 'oid-lane-dev', '${PRIMARY}', '${DEV}', 'h-lane', 'LANE-1',
            'claude-code', 'hashLane', '2026-07-01 00:00:00+00', '2026-07-31 23:59:00+00',
            '${REGION}', '${OU}', '${OU}');
  `)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM attribution_record WHERE instance_id = ${INSTANCE}::uuid`
})

describe('billing lane — the write-time truth table (§12)', () => {
  it('stamps each of the four verdicts, and folds case + whitespace into the canonical one', async () => {
    await join([
      span({ runId: 'req-primary', ts: '2026-07-10T09:00:00Z', emittingEmail: PRIMARY }),
      span({ runId: 'req-alias', ts: '2026-07-10T09:01:00Z', emittingEmail: ALIAS }),
      span({ runId: 'req-unflagged', ts: '2026-07-10T09:02:00Z', emittingEmail: UNFLAGGED }),
      span({ runId: 'req-absent', ts: '2026-07-10T09:03:00Z' }),
      span({ runId: 'req-padded', ts: '2026-07-10T09:04:00Z', emittingEmail: '  DEV@example.com  ' }),
    ])

    const rows = await ledger()
    expect(rows.map((r) => [r.source_run_id, r.billing_lane])).toEqual([
      ['req-absent', 'unknown'],
      ['req-alias', 'provider-billed'],
      ['req-padded', 'provider-billed'],
      ['req-primary', 'provider-billed'],
      ['req-unflagged', 'self-billed'],
    ])

    const byRun = new Map(rows.map((r) => [r.source_run_id, r]))
    expect(byRun.get('req-padded')!.emitting_email).toBe(PRIMARY)
    expect(byRun.get('req-alias')!.emitting_email).toBe(ALIAS)
    expect(byRun.get('req-absent')!.emitting_email).toBeNull()
  })

  it('classifies COST and TOKENS identically — one row carries both, so they cannot describe different populations', async () => {
    await join([
      span({ runId: 'req-ct-self', ts: '2026-07-11T09:00:00Z', emittingEmail: UNFLAGGED, tokens: 4242, cost: 9.5 }),
      span({ runId: 'req-ct-prov', ts: '2026-07-11T09:01:00Z', emittingEmail: PRIMARY, tokens: 1111, cost: 3.25 }),
    ])
    const rows = await ledger()
    const self = rows.find((r) => r.source_run_id === 'req-ct-self')!
    const prov = rows.find((r) => r.source_run_id === 'req-ct-prov')!
    expect([self.billing_lane, self.tokens, Number(self.cost_usd)]).toEqual(['self-billed', '4242', 9.5])
    expect([prov.billing_lane, prov.tokens, Number(prov.cost_usd)]).toEqual(['provider-billed', '1111', 3.25])
  })

  it('MONEY STILL BINDS TO THE INSTANCE: an address belonging to another teammate does not move the spend', async () => {
    await join([span({ runId: 'req-foreign', ts: '2026-07-12T09:00:00Z', emittingEmail: OTHERS_PRIMARY })])
    const [row] = await ledger()
    expect(row!.teammate_id).toBe(DEV)
    expect(row!.billing_lane).toBe('self-billed')
  })

  it('MIXED SESSIONS resolve PER RECORD: one claude_session_id, two addresses, two lanes', async () => {
    const CONV = 'conv-mixed-0119'
    await join([
      span({ runId: 'req-mix-a', ts: '2026-07-13T09:00:00Z', emittingEmail: PRIMARY, conv: CONV }),
      span({ runId: 'req-mix-b', ts: '2026-07-13T09:05:00Z', emittingEmail: UNFLAGGED, conv: CONV }),
    ])
    const rows = await ledger()
    expect(rows.every((r) => r.claude_session_id === CONV)).toBe(true)
    expect(rows.map((r) => [r.source_run_id, r.billing_lane])).toEqual([
      ['req-mix-a', 'provider-billed'],
      ['req-mix-b', 'self-billed'],
    ])
  })
})

describe('billing lane — replay is FILL-ONLY-WHEN-MISSING (§5)', () => {
  it('fills an unknown row exactly once, then never overwrites the decided lane', async () => {
    const TS = '2026-07-14T09:00:00Z'
    const RUN = 'req-backfill'

    await join([span({ runId: RUN, ts: TS })])
    let [row] = await ledger()
    expect([row!.billing_lane, row!.emitting_email, row!.emitting_org_id]).toEqual(['unknown', null, null])

    await join([span({ runId: RUN, ts: TS, emittingEmail: PRIMARY, organizationId: 'org-alpha' })])
    ;[row] = await ledger()
    expect([row!.billing_lane, row!.emitting_email, row!.emitting_org_id]).toEqual([
      'provider-billed',
      PRIMARY,
      'org-alpha',
    ])

    await join([span({ runId: RUN, ts: TS, emittingEmail: UNFLAGGED, organizationId: 'org-beta' })])
    const rows = await ledger()
    expect(rows).toHaveLength(1)
    expect([rows[0]!.billing_lane, rows[0]!.emitting_email, rows[0]!.emitting_org_id]).toEqual([
      'provider-billed',
      PRIMARY,
      'org-alpha',
    ])
  })

  it('a replay never touches the amount or the dimensions it conflicts with', async () => {
    const TS = '2026-07-15T09:00:00Z'
    const RUN = 'req-amount'
    await join([span({ runId: RUN, ts: TS, tokens: 500, cost: 7.75 })])
    const before = (await ledger())[0]!
    await join([span({ runId: RUN, ts: TS, emittingEmail: PRIMARY, tokens: 999999, cost: 4321 })])
    const after = (await ledger())[0]!
    expect(after.cost_usd).toBe(before.cost_usd)
    expect(after.tokens).toBe(before.tokens)
    expect(after.teammate_id).toBe(before.teammate_id)
    expect(after.billing_lane).toBe('provider-billed')
  })

  it('an enriching replay RE-KEYS the incremental rollup; a no-op replay does not', async () => {
    const DAY = '2026-07-20'
    const TS = `${DAY}T09:00:00Z`
    const RUN = 'req-rekey'

    const cellsForDay = async (): Promise<number> => {
      const [r] = await t.client<{ n: string }[]>`
        SELECT COUNT(*)::text AS n FROM attribution_aggregate
         WHERE scope_type = 'teammate' AND scope_id = ${DEV}::uuid
           AND (period_start AT TIME ZONE 'UTC')::date = ${DAY}::date`
      return Number(r!.n)
    }
    const recordedAt = async (): Promise<string> => {
      const [r] = await t.client<{ ts: string }[]>`
        SELECT ts_recorded::text AS ts FROM attribution_record
         WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = ${RUN}`
      return r!.ts
    }

    await join([span({ runId: RUN, ts: TS })])
    await t.client`
      UPDATE attribution_record SET ts_recorded = now() - interval '45 days'
       WHERE instance_id = ${INSTANCE}::uuid AND source_run_id = ${RUN}`

    await t.client`DELETE FROM attribution_aggregate`
    await t.client`DELETE FROM worker_run WHERE worker_name = 'aggregate-rollup'`
    await t.client`
      INSERT INTO worker_run (worker_name, status, result, started_at)
      VALUES ('aggregate-rollup', 'success', '{"backfillComplete":true}'::jsonb, now())`

    const baseline = await runAggregateRollup(t.db, { lookbackDays: 2, freezeFloorDays: null })
    expect(baseline.mode).toBe('incremental')
    expect(await cellsForDay()).toBe(0)

    await join([span({ runId: RUN, ts: TS, emittingEmail: PRIMARY })])
    const filled = (await ledger())[0]!
    expect(filled.billing_lane).toBe('provider-billed')

    const after = await runAggregateRollup(t.db, { lookbackDays: 2, freezeFloorDays: null })
    expect(after.mode).toBe('incremental')
    expect(await cellsForDay()).toBeGreaterThan(0)

    const settled = await recordedAt()
    await join([span({ runId: RUN, ts: TS, emittingEmail: PRIMARY })])
    expect(await recordedAt()).toBe(settled)
  })
})
