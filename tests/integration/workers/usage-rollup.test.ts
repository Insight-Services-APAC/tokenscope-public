// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  runUsageRollup,
  consumeRefreshRequest,
  REFRESH_DAYS,
  NARROW_REFRESH_DAYS,
  rollupLookbackSinceSql,
} from '../../../server/workers/usage-rollup'
import { sql } from 'drizzle-orm'

let t: TestDb
let regionId = ''
let unitId = ''
let tmA = ''
let tmB = ''
let instB = ''

const footing = async () => {
  const [row] = await t.client<
    { v_n: number; v_usd: string; v_tok: string; r_n: number; r_usd: string; r_tok: string }[]
  >`
    SELECT
      (SELECT COUNT(*) FILTER (WHERE share_rank = 1)::int FROM v_resolved_usage) AS v_n,
      (SELECT COALESCE(SUM(cost_usd), 0)::text FROM v_resolved_usage) AS v_usd,
      (SELECT COALESCE(SUM(tokens), 0)::text FROM v_resolved_usage) AS v_tok,
      (SELECT COALESCE(SUM(record_count), 0)::int FROM usage_rollup_daily) AS r_n,
      (SELECT COALESCE(SUM(cost_usd), 0)::text FROM usage_rollup_daily) AS r_usd,
      (SELECT COALESCE(SUM(tokens), 0)::text FROM usage_rollup_daily) AS r_tok`
  return row!
}

const dimIdentityDiff = async (): Promise<number> => {
  const [row] = await t.client<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM (
      (SELECT (u.ts_event AT TIME ZONE 'UTC')::date AS day,
              u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id, u.project_id,
              u.tool, u.model, u.usage_provenance, u.model_gap_reason, NULLIF(u.activity, '') AS activity,
              NULLIF(u.identity_state, '') AS identity_state,
              u.basis, u.assignment_id,
              COALESCE(SUM(u.cost_usd), 0)::numeric(14, 6) AS cost_usd,
              COALESCE(SUM(u.tokens), 0)::bigint AS tokens,
              (COUNT(*) FILTER (WHERE u.share_rank = 1))::int AS record_count
       FROM v_resolved_usage u
       GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14
       EXCEPT ALL
       SELECT day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
              tool, model, usage_provenance, model_gap_reason, activity, identity_state,
              basis, assignment_id,
              cost_usd, tokens, record_count
       FROM usage_rollup_daily)
      UNION ALL
      (SELECT day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
              tool, model, usage_provenance, model_gap_reason, activity, identity_state,
              basis, assignment_id,
              cost_usd, tokens, record_count
       FROM usage_rollup_daily
       EXCEPT ALL
       SELECT (u.ts_event AT TIME ZONE 'UTC')::date,
              u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id, u.project_id,
              u.tool, u.model, u.usage_provenance, u.model_gap_reason, NULLIF(u.activity, ''),
              NULLIF(u.identity_state, ''),
              u.basis, u.assignment_id,
              COALESCE(SUM(u.cost_usd), 0)::numeric(14, 6),
              COALESCE(SUM(u.tokens), 0)::bigint,
              (COUNT(*) FILTER (WHERE u.share_rank = 1))::int
       FROM v_resolved_usage u
       GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14)
    ) d`
  return row!.n
}

const identityStateFootingDiff = async (): Promise<number> => {
  const [row] = await t.client<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM (
      (SELECT (u.ts_event AT TIME ZONE 'UTC')::date AS day,
              NULLIF(u.identity_state, '') AS identity_state,
              COALESCE(SUM(u.cost_usd), 0)::numeric(14, 6) AS cost_usd,
              COALESCE(SUM(u.tokens), 0)::bigint AS tokens,
              (COUNT(*) FILTER (WHERE u.share_rank = 1))::int AS record_count
       FROM v_resolved_usage u GROUP BY 1, 2
       EXCEPT ALL
       SELECT day, identity_state,
              SUM(cost_usd)::numeric(14, 6), SUM(tokens)::bigint, SUM(record_count)::int
       FROM usage_rollup_daily GROUP BY 1, 2)
      UNION ALL
      (SELECT day, identity_state,
              SUM(cost_usd)::numeric(14, 6), SUM(tokens)::bigint, SUM(record_count)::int
       FROM usage_rollup_daily GROUP BY 1, 2
       EXCEPT ALL
       SELECT (u.ts_event AT TIME ZONE 'UTC')::date, NULLIF(u.identity_state, ''),
              COALESCE(SUM(u.cost_usd), 0)::numeric(14, 6),
              COALESCE(SUM(u.tokens), 0)::bigint,
              (COUNT(*) FILTER (WHERE u.share_rank = 1))::int
       FROM v_resolved_usage u GROUP BY 1, 2)
    ) d`
  return row!.n
}

const runToComplete = async (opts?: Parameters<typeof runUsageRollup>[1]) => {
  for (let i = 0; i < 20; i++) {
    const r = await runUsageRollup(t.db, opts)
    if (r.backfillComplete) return r
  }
  throw new Error('backfill did not complete in 20 runs')
}

beforeAll(async () => {
  t = await startTestDb()
  const c = t.client

  await c`INSERT INTO region (code, display_name) VALUES ('url', 'Usage Rollup Region')`
  ;[{ id: regionId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='url'`
  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'url'::ltree, 'url-cc', 'URL CC', 'practice', true)`
  ;[{ id: unitId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='url-cc'`

  const mkTeammate = async (email: string) => {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${regionId}::uuid, ${unitId}::uuid)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  tmA = await mkTeammate('a@url.test')
  tmB = await mkTeammate('b@url.test')

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
      region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${tmA}::uuid, '2026-09-06'::date, 'claude-ai', 1000, 1000, 17, 'anthropic-analytics-api',
      ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'ingest-snapshot')`
  await c`INSERT INTO provider_usage_fact
      (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
       region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('anthropic-analytics-api', 'anthropic', ${tmA}::uuid, 'a@url.test',
            '2026-09-06'::date, 'claude-ai', 'claude-haiku-4-6', 'tokens', 10,
            ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`

  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${tmA}::uuid, ${regionId}::uuid, ${unitId}::uuid, '2026-09-07'::date, 'claude-code', 9, 18000, 'api-reconciled')`
  const [{ id: fillId }] = await c<{ id: string }[]>`
    SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id=${tmA}::uuid AND day='2026-09-07'::date`
  await c`INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens)
    VALUES (${fillId}::uuid, 'claude-sonnet-4-6', 6, 12000)`

  instB = randomUUID()
  await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, cost_owning_unit_id, project_code_hash, raw_project_code)
    VALUES (${instB}::uuid, 'oid-b@url.test', ${tmB}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'h', 'P')`
  const arm1 = async (
    day: string,
    hour: number,
    conv: string,
    usd: number,
    tokens: number,
    identity: string | null = null,
  ) => {
    await c`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state)
      VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', ${tokens}, ${usd}, 'tier-1', 'estimated',
              (${day}::date::timestamp AT TIME ZONE 'UTC') + make_interval(hours => ${hour}), ${conv},
              ${identity})`
  }
  await arm1('2026-09-06', 10, 'conv-url-keep', 40, 80000)
  await arm1('2026-09-06', 11, 'conv-url-keep', 5, 10000)
  await arm1('2026-09-08', 10, 'conv-url-flip', 12, 24000)
  await arm1('2026-09-05', 9, 'conv-url-prov', 7, 14000, 'provisional')
  await arm1('2026-09-05', 10, 'conv-url-conf', 8, 16000, 'confirmed')

  for (const [hour, activity] of [[10, ''], [11, null]] as const) {
    await c`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, activity)
      VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, 1.5, 'tier-1', 'estimated',
              (${'2026-09-04'}::date::timestamp AT TIME ZONE 'UTC') + make_interval(hours => ${hour}),
              ${'conv-url-blank-' + hour}, ${activity})`
  }
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('usage-rollup', () => {
  it('backfills full history and FOOTS against the view (cost, tokens, records)', async () => {
    const r = await runToComplete()
    expect(r.mode).toBe('backfill')
    const f = await footing()
    expect(f.r_usd).toBe(f.v_usd)
    expect(f.r_tok).toBe(f.v_tok)
    expect(f.r_n).toBe(f.v_n)
    const [base] = await t.client<{ n: number; usd: string; tok: string }[]>`
      SELECT COUNT(*)::int AS n, COALESCE(SUM(cost_usd), 0)::text AS usd, COALESCE(SUM(tokens), 0)::text AS tok
        FROM v_complete_usage WHERE identity_state IS DISTINCT FROM 'provisional'`
    expect(f.r_usd).toBe(base!.usd)
    expect(f.r_tok).toBe(base!.tok)
    expect(f.r_n).toBe(base!.n)
    expect(await dimIdentityDiff()).toBe(0)
    const [kv] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM kv_store
      WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
    expect(kv!.n).toBe(1)
    const [cell] = await t.client<{ record_count: number; cost_usd: string }[]>`
      SELECT record_count, cost_usd::text FROM usage_rollup_daily
      WHERE teammate_id = ${tmB}::uuid AND day = '2026-09-06'::date AND usage_provenance = 'otel-emitted'`
    expect(cell!.record_count).toBe(2)
    expect(Number(cell!.cost_usd)).toBe(45)
    const blank = await t.client<{ activity: string | null; record_count: number; cost_usd: string }[]>`
      SELECT activity, record_count, cost_usd::text FROM usage_rollup_daily
      WHERE teammate_id = ${tmB}::uuid AND day = '2026-09-04'::date AND usage_provenance = 'otel-emitted'`
    expect(blank).toHaveLength(1)
    expect(blank[0]!.activity).toBeNull()
    expect(blank[0]!.record_count).toBe(2)
    expect(Number(blank[0]!.cost_usd)).toBe(3)
    const provs = await t.client<{ p: string }[]>`
      SELECT DISTINCT usage_provenance AS p FROM usage_rollup_daily ORDER BY 1`
    expect(provs.map((r2) => r2.p)).toEqual(['api-reconciled', 'otel-emitted', 'provider-usage'])
    const fan = await t.client<{ identity_state: string | null; cost_usd: string }[]>`
      SELECT identity_state, cost_usd::text FROM usage_rollup_daily
      WHERE teammate_id = ${tmB}::uuid AND day = '2026-09-05'::date
        AND usage_provenance = 'otel-emitted'
      ORDER BY identity_state`
    expect(fan.map((r2) => r2.identity_state)).toEqual(['confirmed'])
    expect(Number(fan[0]!.cost_usd)).toBe(8)
    const states = await t.client<{ s: string | null }[]>`
      SELECT DISTINCT identity_state AS s FROM usage_rollup_daily ORDER BY 1`
    expect(states.map((r2) => r2.s)).toEqual(['confirmed', null])
    expect(await identityStateFootingDiff()).toBe(0)
  })

  it('a chunk-capped backfill RESUMES: incomplete first, complete later, identity holds', async () => {
    for (let d = 1; d <= 12; d++) {
      const day = `2026-08-${String(d).padStart(2, '0')}`
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
           tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
                'claude-code', 'claude-sonnet-4-6', 'input', 1000, 1, 'tier-1', 'estimated',
                (${day}::date::timestamp AT TIME ZONE 'UTC') + interval '9 hours', ${'conv-url-' + day})`
    }
    await t.client`DELETE FROM usage_rollup_daily`
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup'`

    const first = await runUsageRollup(t.db, { maxChunksPerRun: 1, retagLookbackDays: 0 })
    expect(first.mode).toBe('backfill')
    expect(first.backfillComplete).toBe(false)
    const second = await runUsageRollup(t.db, { maxChunksPerRun: 1, retagLookbackDays: 0 })
    expect(second.mode).toBe('backfill')
    expect(second.backfillComplete).toBe(true)
    expect(await dimIdentityDiff()).toBe(0)
  })

  it('idempotent: an incremental run after backfill changes nothing', async () => {
    const before = await footing()
    const r = await runUsageRollup(t.db)
    expect(r.mode).toBe('incremental')
    const after = await footing()
    expect(after).toEqual(before)
    expect(await dimIdentityDiff()).toBe(0)
  })

  it('the source-write signal ADVANCES: a day recomputed after its write drops out', async () => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 500, 2, 'tier-1', 'estimated',
              '2026-06-01T10:00:00Z'::timestamptz, 'conv-url-old')`
    const r = await runUsageRollup(t.db)
    expect(r.mode).toBe('incremental')
    const [cell] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_daily WHERE day = '2026-06-01'::date`
    expect(cell!.n).toBe(1)

    const [state] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_slice
       WHERE day = '2026-06-01'::date AND tool = 'claude-code'`
    expect(state!.n).toBe(1)

    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() + interval '2 minutes', sessions_at = now() + interval '2 minutes'
      WHERE day = '2026-06-01'::date`
    await runUsageRollup(t.db)
    const [after] = await t.client<{ fresh: boolean }[]>`
      SELECT bool_and(rebuilt_at > now() + interval '1 minute') AS fresh
      FROM usage_rollup_slice WHERE day = '2026-06-01'::date`
    expect(after!.fresh).toBe(true)

    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() + interval '2 minutes', sessions_at = now() - interval '1 hour'
      WHERE day = '2026-06-01'::date`
    await runUsageRollup(t.db)
    const [retaken] = await t.client<{ ok: boolean }[]>`
      SELECT bool_and(sessions_at > now() - interval '5 minutes' AND sessions_at = rebuilt_at) AS ok
      FROM usage_rollup_slice WHERE day = '2026-06-01'::date`
    expect(retaken!.ok).toBe(true)

    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() - interval '1 hour', sessions_at = now() - interval '1 hour'
      WHERE day = '2026-06-01'::date`
    await runUsageRollup(t.db)
    const [again] = await t.client<{ recomputed: boolean }[]>`
      SELECT bool_and(rebuilt_at > now() - interval '5 minutes') AS recomputed
      FROM usage_rollup_slice WHERE day = '2026-06-01'::date`
    expect(again!.recomputed).toBe(true)
  })

  it('quarantine flip: queued teammate is recomputed, excluded rows leave, request drains', async () => {
    await t.client`INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id,
         session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
      VALUES ('conv-url-flip', ${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid,
              '2026-09-08T00:00:00Z'::timestamptz, '2026-09-08T01:00:00Z'::timestamptz,
              '2026-09-01T00:00:00Z'::timestamptz, 12, 24000, 'api-uncorroborated')`
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${tmB}::uuid)
      ON CONFLICT (teammate_id) DO UPDATE SET requested_at = now()`

    const r = await runUsageRollup(t.db)
    expect(r.refreshedTeammates).toBe(1)

    const [gone] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_daily
      WHERE teammate_id = ${tmB}::uuid AND day = '2026-09-08'::date`
    expect(gone!.n).toBe(0)
    const f = await footing()
    expect(f.r_usd).toBe(f.v_usd)
    expect(f.r_n).toBe(f.v_n)
    const [q] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_refresh`
    expect(q!.n).toBe(0)
  })

  it('a request from a SLOW writer is not consumed by a drain that never did its work', async () => {
    let captured = ''
    await t.client.begin(async (tx) => {
      await tx`SELECT 1`

      await t.client`INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
        VALUES (${tmB}::uuid, statement_timestamp())`
      const [row] = await t.client<{ at: string }[]>`
        SELECT requested_at::text AS at FROM usage_rollup_refresh
         WHERE teammate_id = ${tmB}::uuid`
      captured = row!.at

      await tx`INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
        VALUES (${tmB}::uuid, statement_timestamp())
        ON CONFLICT (teammate_id) DO UPDATE
          SET requested_at = GREATEST(
                usage_rollup_refresh.requested_at + interval '1 microsecond',
                statement_timestamp())`
    })

    const [stored] = await t.client<{ at: string }[]>`
      SELECT requested_at::text AS at FROM usage_rollup_refresh WHERE teammate_id = ${tmB}::uuid`
    expect(
      stored!.at > captured,
      'the slow writer stamped its request at or before the capture — the drain will eat it',
    ).toBe(true)

    await consumeRefreshRequest(t.db, { teammate_id: tmB, requested_at: captured })
    const [left] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_refresh WHERE teammate_id = ${tmB}::uuid`
    expect(left!.n, 'the slow writer\'s invalidation was consumed by a drain that never did its work').toBe(1)

    await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id = ${tmB}::uuid`
  })

  it('keeps cache-read tokens apart inside the token total, and foots them against the view (issue 1032)', async () => {
    for (const [type, tokens, usd] of [['input', 400, 1], ['output', 100, 2], ['cache-read', 9000, 0.5]] as const) {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
           tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
                'claude-code', 'claude-sonnet-4-6', ${type}, ${tokens}, ${usd}, 'tier-1', 'estimated',
                '2026-06-02T10:00:00Z'::timestamptz, 'conv-1032-cache')`
    }
    await runUsageRollup(t.db)
    const [cell] = await t.client<{ tokens: string; cache: string }[]>`
      SELECT SUM(tokens)::text AS tokens, SUM(cache_read_tokens)::text AS cache FROM usage_rollup_daily
       WHERE teammate_id = ${tmB}::uuid AND day = '2026-06-02'::date`
    expect([cell!.tokens, cell!.cache]).toEqual(['9500', '9000'])
    const [foot] = await t.client<{ v: string; r: string }[]>`
      SELECT (SELECT COALESCE(SUM(tokens), 0)::text FROM v_resolved_usage WHERE token_type = 'cache-read') AS v,
             (SELECT COALESCE(SUM(cache_read_tokens), 0)::text FROM usage_rollup_daily) AS r`
    expect(foot!.r).toBe(foot!.v)
  })

  it('counts the unpriced tokens of a cell that also holds priced usage, from the event’s own record, never from a zero cost', async () => {
    const priced = ['input', 600, 3, '10:00:00', null] as const
    const noRate = ['input', 250, 0, '10:05:00', { cost_availability: 'rate-unavailable' }] as const
    const pricedOnAnotherTokenType = ['output', 90, 0, '10:00:00', { codex_cost_source: 'native-usd' }] as const
    for (const [type, tokens, usd, at, meta] of [priced, noRate, pricedOnAnotherTokenType]) {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
           tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, metadata)
        VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
                'codex', 'gpt-5', ${type}, ${tokens}, ${usd}, 'tier-1', 'estimated',
                ${`2026-06-03T${at}Z`}::timestamptz, 'conv-unpriced', ${meta === null ? null : JSON.stringify(meta)}::jsonb)`
    }
    await runUsageRollup(t.db)
    const [cell] = await t.client<{ usd: string; tokens: string; unpriced: string }[]>`
      SELECT SUM(cost_usd)::numeric(14, 2)::text AS usd, SUM(tokens)::text AS tokens, SUM(unpriced_tokens)::text AS unpriced
        FROM usage_rollup_daily WHERE teammate_id = ${tmB}::uuid AND day = '2026-06-03'::date AND tool = 'codex'`
    expect([cell!.usd, cell!.tokens, cell!.unpriced]).toEqual(['3.00', '940', '250'])
  })

  it('counts an unpriced record with no tokens in a cell that also holds priced usage, so the day stays flagged', async () => {
    const priced = ['input', 600, 3, '11:00:00', null] as const
    const creditsOnly = ['input', 0, 0, '11:05:00', { cost_availability: 'rate-unavailable', openai_credit_micros: 25_000 }] as const
    for (const [type, tokens, usd, at, meta] of [priced, creditsOnly]) {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
           tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, metadata)
        VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
                'codex', 'gpt-5', ${type}, ${tokens}, ${usd}, 'tier-1', 'estimated',
                ${`2026-06-04T${at}Z`}::timestamptz, 'conv-credits-only', ${meta === null ? null : JSON.stringify(meta)}::jsonb)`
    }
    await runUsageRollup(t.db)
    const [cell] = await t.client<{ usd: string; tokens: string; unpriced: string; records: string }[]>`
      SELECT SUM(cost_usd)::numeric(14, 2)::text AS usd, SUM(tokens)::text AS tokens,
             SUM(unpriced_tokens)::text AS unpriced, SUM(unpriced_records)::text AS records
        FROM usage_rollup_daily WHERE teammate_id = ${tmB}::uuid AND day = '2026-06-04'::date AND tool = 'codex'`
    expect([cell!.usd, cell!.tokens, cell!.unpriced, cell!.records]).toEqual(['3.00', '600', '0', '1'])
    const [view] = await t.client<{ records: string }[]>`
      SELECT SUM(unpriced_records)::text AS records FROM v_usage_rollup_current
       WHERE teammate_id = ${tmB}::uuid AND day = '2026-06-04'::date AND tool = 'codex'`
    expect(view!.records).toBe('1')
  })
})

describe('usage-rollup — narrow steady state + the daily wide pass (O5)', () => {
  const wideThroughCount = async (): Promise<number> => {
    const [row] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM kv_store
      WHERE mount = 'usage-rollup' AND key = 'wide-through'`
    return row!.n
  }

  it('narrow: an incremental run with the gate closed recomputes only the 3-day window', async () => {
    const r = await runUsageRollup(t.db, { wideHourUtc: 24, retagLookbackDays: 0 })
    expect(r.mode).toBe('incremental')
    expect(r.wide).toBe(false)
    expect(r.daysRecomputed).toBe(NARROW_REFRESH_DAYS + 1)
  })

  it('wide pass: marker absent + hour reached → the REFRESH_DAYS window, marker stamped; second run narrow', async () => {
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-through'`
    const wideRun = await runUsageRollup(t.db, { wideHourUtc: 0, retagLookbackDays: 0 })
    expect(wideRun.mode).toBe('incremental')
    expect(wideRun.wide).toBe(true)
    expect(wideRun.daysRecomputed).toBe(REFRESH_DAYS + 1)

    const [kv] = await t.client<{ current: boolean }[]>`
      SELECT (value = ((now() AT TIME ZONE 'UTC')::date)::text) AS current
      FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-through'`
    expect(kv).toBeTruthy()
    expect(kv!.current).toBe(true)
    const [width] = await t.client<{ value: string }[]>`
      SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
    expect(width?.value).toBe(String(REFRESH_DAYS))

    const second = await runUsageRollup(t.db, { wideHourUtc: 0, retagLookbackDays: 0 })
    expect(second.wide).toBe(false)
    expect(second.daysRecomputed).toBe(NARROW_REFRESH_DAYS + 1)

    expect(await dimIdentityDiff()).toBe(0)
  })

  it('a sweep marker from before the width changed: the next run goes wide at any hour (issue 751)', async () => {
    await t.client`INSERT INTO kv_store (mount, key, value)
      VALUES ('usage-rollup', 'wide-through', ((now() AT TIME ZONE 'UTC')::date)::text)
      ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
    const run = await runUsageRollup(t.db, { wideHourUtc: 24, retagLookbackDays: 0 })
    expect(run.wide).toBe(true)
    expect(run.daysRecomputed).toBe(REFRESH_DAYS + 1)
    const [width] = await t.client<{ value: string }[]>`
      SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
    expect(width?.value).toBe(String(REFRESH_DAYS))
    const next = await runUsageRollup(t.db, { wideHourUtc: 24, retagLookbackDays: 0 })
    expect(next.wide).toBe(false)
  })

  it('mid-wide crash: a throwing chunk leaves the marker UNWRITTEN; the re-run writes it (dr-H5)', async () => {
    const [{ anchor: crashAnchor }] = await t.client<{ anchor: string }[]>`
      SELECT ((now() AT TIME ZONE 'UTC')::date - 5)::text AS anchor`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 700, 3, 'tier-1', 'estimated',
              (${crashAnchor}::date::timestamp AT TIME ZONE 'UTC') + interval '9 hours',
              'conv-url-wide-crash')`
    await t.client.unsafe(`CREATE FUNCTION url_poison() RETURNS trigger AS $$
      BEGIN
        IF NEW.day = '${crashAnchor}'::date THEN
          RAISE EXCEPTION 'poisoned chunk (test)';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`)
    await t.client`CREATE TRIGGER url_poison_trg BEFORE INSERT ON usage_rollup_daily
      FOR EACH ROW EXECUTE FUNCTION url_poison()`
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-through'`
    try {
      const crashed = await runUsageRollup(t.db, { forceWide: true, retagLookbackDays: 0 }).then(
        () => null,
        (e: unknown) => e,
      )
      expect(crashed).toBeTruthy()
      expect(String((crashed as { cause?: unknown }).cause ?? crashed)).toContain('poisoned chunk')
      expect(await wideThroughCount()).toBe(0)
    } finally {
      await t.client`DROP TRIGGER url_poison_trg ON usage_rollup_daily`
      await t.client`DROP FUNCTION url_poison()`
    }

    const retry = await runUsageRollup(t.db, { forceWide: true, retagLookbackDays: 0 })
    expect(retry.wide).toBe(true)
    expect(await wideThroughCount()).toBe(1)
    expect(await dimIdentityDiff()).toBe(0)
  })

  it('empty-table probe: TRUNCATE forces backfill despite BOTH markers, clears them, rebuilds (dr-H5)', async () => {
    const [pre] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM kv_store
      WHERE mount = 'usage-rollup' AND key IN ('backfill-complete', 'wide-through')`
    expect(pre!.n).toBe(2)
    await t.client`TRUNCATE usage_rollup_daily`

    const first = await runUsageRollup(t.db, { maxChunksPerRun: 1, retagLookbackDays: 0 })
    expect(first.mode).toBe('backfill')
    expect(first.backfillComplete).toBe(false)
    expect(first.wide).toBe(false)
    const [cleared] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM kv_store
      WHERE mount = 'usage-rollup' AND key IN ('backfill-complete', 'wide-through', 'wide-days')`
    expect(cleared!.n).toBe(0)

    const done = await runToComplete({ maxChunksPerRun: 1, retagLookbackDays: 0 })
    expect(done.mode).toBe('backfill')
    expect(await dimIdentityDiff()).toBe(0)
    const f = await footing()
    expect(f.r_usd).toBe(f.v_usd)
    expect(f.r_tok).toBe(f.v_tok)
    expect(f.r_n).toBe(f.v_n)
  })
})

describe('usage-rollup — identity-state restate (R5b)', () => {
  it('confirming an old-day enrolment: no cell before (provisional never counts); exactly one after, the confirmed one', async () => {
    const { confirmProvisionalInstance } = await import('../../../server/auth/confirm-instance')

    const shadowOid = `provisional:${randomUUID()}`
    const [{ anchor }] = await t.client<{ anchor: string }[]>`
      SELECT ((now() AT TIME ZONE 'UTC')::date - 70)::text AS anchor`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, provisional)
      VALUES (${shadowOid}, 'a@url.test', 'shadow of a', ${regionId}::uuid, ${unitId}::uuid, true)`
    const [{ id: shadowId }] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM teammate WHERE entra_oid = ${shadowOid}`
    const instanceId = randomUUID()
    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id,
         identity_state, claimed_email, project_code_hash, raw_project_code)
      VALUES (${instanceId}::uuid, ${shadowOid}, ${shadowId}::uuid, 'claude-code',
              ${regionId}::uuid, ${unitId}::uuid, 'provisional', 'a@url.test', 'h', 'P')`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state)
      VALUES (${instanceId}::uuid, ${shadowId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 900, 4, 'tier-1', 'estimated',
              (${anchor}::date::timestamp AT TIME ZONE 'UTC') + interval '9 hours',
              'conv-url-restate', 'provisional')`

    await runUsageRollup(t.db)
    const before = await t.client<{ identity_state: string | null; teammate_id: string }[]>`
      SELECT identity_state, teammate_id::text AS teammate_id FROM usage_rollup_daily
      WHERE day = ${anchor}::date AND teammate_id IN (${shadowId}::uuid, ${tmA}::uuid)
        AND usage_provenance = 'otel-emitted'`
    expect(before.length).toBe(0)

    await t.client`UPDATE attribution_record SET ts_recorded = now() - interval '30 days'
      WHERE claude_session_id = 'conv-url-restate'`
    await runUsageRollup(t.db)
    const unreachable = await t.client<{ identity_state: string | null }[]>`
      SELECT identity_state FROM usage_rollup_daily
      WHERE day = ${anchor}::date AND teammate_id IN (${shadowId}::uuid, ${tmA}::uuid)
        AND usage_provenance = 'otel-emitted'`
    expect(unreachable.length).toBe(0)

    await confirmProvisionalInstance(t.db as never, {
      realTeammateId: tmA,
      realTeammateEmail: 'a@url.test',
      instanceId,
    })

    await runUsageRollup(t.db)
    const after = await t.client<{ identity_state: string | null; teammate_id: string }[]>`
      SELECT identity_state, teammate_id::text AS teammate_id FROM usage_rollup_daily
      WHERE day = ${anchor}::date AND teammate_id IN (${shadowId}::uuid, ${tmA}::uuid)
        AND usage_provenance = 'otel-emitted'`
    expect(after.length).toBe(1)
    expect(after[0]!.identity_state).toBe('confirmed')
    expect(after[0]!.teammate_id).toBe(tmA)
    expect(await dimIdentityDiff()).toBe(0)
    expect(await identityStateFootingDiff()).toBe(0)
  })
})

describe('usage-rollup — a mass identity confirmation exceeding the per-run cap converges across runs (R5b.4)', () => {
  it('confirm spanning 12 days at cap 10: run 1 leaves a 2-day remainder with no cell yet, run 2 fills it', async () => {
    const { confirmProvisionalInstance } = await import('../../../server/auth/confirm-instance')

    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      VALUES ('oid-c@url.test', 'c@url.test', 'c@url.test', ${regionId}::uuid, ${unitId}::uuid)`
    const [{ id: tmC }] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM teammate WHERE email = 'c@url.test'`
    const shadowOid = `provisional:${randomUUID()}`
    const spanFixedBeforeEveryFixtureDayInThisFile = '2026-05-15'
    const span0 = spanFixedBeforeEveryFixtureDayInThisFile
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, provisional)
      VALUES (${shadowOid}, 'c@url.test', 'shadow of c', ${regionId}::uuid, ${unitId}::uuid, true)`
    const [{ id: shadowId }] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM teammate WHERE entra_oid = ${shadowOid}`
    const instanceId = randomUUID()
    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id,
         identity_state, claimed_email, project_code_hash, raw_project_code)
      VALUES (${instanceId}::uuid, ${shadowOid}, ${shadowId}::uuid, 'claude-code',
              ${regionId}::uuid, ${unitId}::uuid, 'provisional', 'c@url.test', 'h', 'P')`
    for (let i = 0; i < 12; i++) {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
           tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state)
        VALUES (${instanceId}::uuid, ${shadowId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
                'claude-code', 'claude-sonnet-4-6', 'input', 1000, 5, 'tier-1', 'estimated',
                ((${span0}::date + ${i}::int)::timestamp AT TIME ZONE 'UTC') + interval '9 hours',
                ${'conv-url-mass-' + i}, 'provisional')`
    }
    const spanCells = () =>
      t.client<{ day: string; identity_state: string | null; teammate_id: string }[]>`
        SELECT day::text AS day, identity_state, teammate_id::text AS teammate_id
        FROM usage_rollup_daily
        WHERE day >= ${span0}::date
          AND day <= ${span0}::date + 11
        ORDER BY day`

    await runUsageRollup(t.db)
    const before = await spanCells()
    expect(before.length).toBe(0)
    await t.client`UPDATE attribution_record SET ts_recorded = now() - interval '30 days'
      WHERE instance_id = ${instanceId}::uuid`

    await confirmProvisionalInstance(t.db as never, {
      realTeammateId: tmC,
      realTeammateEmail: 'c@url.test',
      instanceId,
    })
    await t.client`UPDATE attribution_record SET ts_recorded = now() - interval '2 minutes'
      WHERE instance_id = ${instanceId}::uuid`
    await t.client`UPDATE usage_rollup_daily
      SET refresh_at = now() - interval '10 minutes', sessions_at = now() - interval '10 minutes'
      WHERE day >= ${span0}::date
        AND day <= ${span0}::date + 11`
    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() - interval '10 minutes', sessions_at = now() - interval '10 minutes'
      WHERE day >= ${span0}::date
        AND day <= ${span0}::date + 11`

    const run1 = await runUsageRollup(t.db, { maxChunksPerRun: 1 })
    expect(run1.mode).toBe('incremental')
    const mid = await spanCells()
    expect(mid.length).toBe(10)
    expect(mid.every((r) => r.identity_state === 'confirmed')).toBe(true)
    const [{ day10 }] = await t.client<{ day10: string }[]>`SELECT (${span0}::date + 9)::text AS day10`
    expect(mid[mid.length - 1]!.day).toBe(day10)
    const deferred = async () =>
      (await t.client`SELECT 1 FROM kv_store WHERE mount = 'usage-rollup' AND key = 'slices-deferred'`).length
    expect(await deferred()).toBe(1)
    expect(run1.slicesDeferred).toBe(true)

    const run2 = await runUsageRollup(t.db, { maxChunksPerRun: 1 })
    expect(run2.mode).toBe('incremental')
    const after = await spanCells()
    expect(after.length).toBe(12)
    expect(after.every((r) => r.identity_state === 'confirmed')).toBe(true)
    expect(after.every((r) => r.teammate_id === tmC)).toBe(true)
    for (let pass = 0; pass < 20 && (await deferred()) > 0; pass++) {
      await runUsageRollup(t.db, { wideHourUtc: 24 })
    }
    expect(await deferred()).toBe(0)
    expect(await dimIdentityDiff()).toBe(0)
    expect(await identityStateFootingDiff()).toBe(0)
  })
})

describe('usage-rollup — rebuilds the slice that changed, and only what changed (issue 672)', () => {
  const sessionRow = async (day: string, tool: string, usd: number, conv: string): Promise<void> => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
              ${tool}, 'claude-sonnet-4-6', 'input', 100, ${usd}, 'tier-1', 'estimated',
              (${day}::date::timestamp AT TIME ZONE 'UTC') + interval '9 hours', ${conv})`
  }
  const versions = async (where = 'TRUE'): Promise<string[]> => {
    const rows = await t.client.unsafe<{ v: string }[]>(
      `SELECT ctid::text || ':' || xmin::text AS v FROM usage_rollup_daily WHERE ${where} ORDER BY 1`,
    )
    return rows.map((r) => r.v)
  }
  const cellUsd = async (day: string, tool: string, teammate = tmB): Promise<number | null> => {
    const [row] = await t.client<{ usd: string | null }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM usage_rollup_daily
       WHERE day = ${day}::date AND tool = ${tool} AND teammate_id = ${teammate}::uuid`
    return row?.usd == null ? null : Number(row.usd)
  }
  const sliceStamp = async (day: string, tool: string): Promise<string | null> => {
    const [row] = await t.client<{ at: string }[]>`
      SELECT rebuilt_at::text AS at FROM usage_rollup_slice WHERE day = ${day}::date AND tool = ${tool}`
    return row?.at ?? null
  }
  const settle = async (day: string): Promise<void> => {
    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() + interval '2 minutes', sessions_at = now() + interval '2 minutes'
      WHERE day = ${day}::date`
  }
  const pendingRebuilds = async (): Promise<number> => {
    const [row] = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM usage_rollup_rebuild`
    return row!.n
  }

  it('a second run with nothing new changes NO row of the rollup', async () => {
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    const before = await versions()
    expect(before.length).toBeGreaterThan(0)
    const r = await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(r.cellsChanged).toBe(0)
    expect(await versions()).toEqual(before)
    const windowOnly = await runUsageRollup(t.db, { wideHourUtc: 24, retagLookbackDays: 0 })
    expect(windowOnly.daysRecomputed).toBe(NARROW_REFRESH_DAYS + 1)
    expect(windowOnly.slicesRecomputed).toBe(0)
    expect(windowOnly.cellsChanged).toBe(0)
    expect(await versions()).toEqual(before)
  })

  it('the wide pass re-reads its whole window and rewrites nothing that is already right', async () => {
    await runUsageRollup(t.db, { forceWide: true, retagLookbackDays: 0 })
    const before = await versions()
    const r = await runUsageRollup(t.db, { forceWide: true, retagLookbackDays: 0 })
    expect(r.daysRecomputed).toBe(REFRESH_DAYS + 1)
    expect(r.cellsChanged).toBe(0)
    expect(await versions()).toEqual(before)
  })

  it('a write to ONE tool rebuilds that tool\'s rows of the day and leaves the other tool\'s alone', async () => {
    const day = '2026-05-10'
    await sessionRow(day, 'claude-code', 3, 'conv-672-code')
    await sessionRow(day, 'copilot-cli', 4, 'conv-672-copilot')
    const first = await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(first.slicesRecomputed).toBeGreaterThanOrEqual(2)
    expect(await cellUsd(day, 'claude-code')).toBe(3)
    expect(await cellUsd(day, 'copilot-cli')).toBe(4)
    expect(await sliceStamp(day, 'claude-code')).not.toBeNull()
    expect(await sliceStamp(day, 'copilot-cli')).not.toBeNull()
    expect(await sliceStamp(day, '')).toBeNull()

    await settle(day)
    const copilotBefore = await versions(`day = '${day}' AND tool = 'copilot-cli'`)
    const copilotStamp = await sliceStamp(day, 'copilot-cli')
    const codeStamp = await sliceStamp(day, 'claude-code')
    await t.client`UPDATE attribution_record SET cost_usd = 5, ts_recorded = now() + interval '5 minutes'
      WHERE claude_session_id = 'conv-672-code'`
    await runUsageRollup(t.db, { wideHourUtc: 24 })

    expect(await cellUsd(day, 'claude-code')).toBe(5)
    expect(await sliceStamp(day, 'claude-code')).not.toBe(codeStamp)
    expect(await versions(`day = '${day}' AND tool = 'copilot-cli'`)).toEqual(copilotBefore)
    expect(await sliceStamp(day, 'copilot-cli')).toBe(copilotStamp)

    await t.client`UPDATE attribution_record SET ts_recorded = now() WHERE claude_session_id = 'conv-672-code'`
  })

  it('a rebuild of ONE person does not make the day look current for everyone else', async () => {
    const day = '2026-05-11'
    await sessionRow(day, 'claude-code', 2, 'conv-672-other')
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
        region_id, org_unit_id, cost_owning_unit_id, dimension_source)
      VALUES (${tmA}::uuid, ${day}::date, 'claude-ai', 10, 10, 7, 'anthropic-analytics-api',
        ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'ingest-snapshot')`
    await t.client`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('anthropic-analytics-api', 'anthropic', ${tmA}::uuid, 'a@url.test',
              ${day}::date, 'claude-ai', 'claude-haiku-4-6', 'tokens', 7,
              ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await cellUsd(day, 'claude-code')).toBe(2)
    expect(await cellUsd(day, 'claude-ai', tmA)).toBe(7)

    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() - interval '1 hour', sessions_at = now() - interval '1 hour'
      WHERE day = ${day}::date`
    await t.client`UPDATE attribution_record SET cost_usd = 6, ts_recorded = now() - interval '5 minutes'
      WHERE claude_session_id = 'conv-672-other'`
    await t.client`UPDATE usage_rollup_daily
      SET refresh_at = now() + interval '10 minutes', sessions_at = now() + interval '10 minutes'
      WHERE day = ${day}::date AND teammate_id = ${tmA}::uuid`

    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await cellUsd(day, 'claude-code')).toBe(6)
  })

  it('a slice rebuilt to EMPTY loses its rows and is known to be current', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const day = '2026-05-12'
    await sessionRow(day, 'claude-code', 9, 'conv-672-gone')
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await cellUsd(day, 'claude-code')).toBe(9)

    await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'conv-672-gone'`
    await requestRollupRebuild(t.db, {
      dedupeKey: 'test-672:gone',
      people: null,
      firstDay: day,
      lastDay: day,
      tool: 'claude-code',
      reason: 'test: a source row was deleted',
    })
    const r = await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(r.rebuildsDrained).toBeGreaterThanOrEqual(1)
    expect(await cellUsd(day, 'claude-code')).toBeNull()
    expect(await pendingRebuilds()).toBe(0)
    const [fresh] = await t.client<{ ok: boolean }[]>`
      SELECT rebuilt_at > now() - interval '5 minutes' AS ok FROM usage_rollup_slice
       WHERE day = ${day}::date AND tool = 'claude-code'`
    expect(fresh?.ok).toBe(true)
  })

  it('a slice that loses one of its rows keeps the others, unwritten (the grouped delete, issue 709)', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const day = '2026-05-18'
    await sessionRow(day, 'claude-code', 5, 'conv-709-keep')
    await sessionRow(day, 'copilot-cli', 7, 'conv-709-gone')
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await cellUsd(day, 'claude-code')).toBe(5)
    expect(await cellUsd(day, 'copilot-cli')).toBe(7)
    const kept = await versions(`day = '${day}' AND tool = 'claude-code'`)
    expect(kept.length).toBeGreaterThan(0)
    const [nulls] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_daily
       WHERE day = ${day}::date AND tool = 'claude-code' AND project_id IS NULL`
    expect(nulls!.n).toBe(kept.length)

    await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'conv-709-gone'`
    await requestRollupRebuild(t.db, {
      dedupeKey: 'test-709:one-gone',
      people: null,
      firstDay: day,
      lastDay: day,
      tool: null,
      reason: 'test: one source row was deleted',
    })
    const r = await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(r.rebuildsDrained).toBeGreaterThanOrEqual(1)
    expect(await cellUsd(day, 'copilot-cli')).toBeNull()
    expect(await cellUsd(day, 'claude-code')).toBe(5)
    expect(await versions(`day = '${day}' AND tool = 'claude-code'`)).toEqual(kept)
  })

  it('a request naming a few people rebuilds THEIR rows over ITS range, and nothing else', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const inRange = '2026-05-13'
    const outOfRange = '2026-05-14'
    await sessionRow(inRange, 'claude-code', 11, 'conv-672-in')
    await sessionRow(outOfRange, 'claude-code', 12, 'conv-672-out')
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    await settle(inRange)
    await settle(outOfRange)
    await t.client`UPDATE usage_rollup_daily SET cost_usd = 999
      WHERE teammate_id = ${tmB}::uuid AND day IN (${inRange}::date, ${outOfRange}::date)`

    await requestRollupRebuild(t.db, {
      dedupeKey: 'test-672:few',
      people: [tmB],
      firstDay: inRange,
      lastDay: inRange,
      tool: 'claude-code',
      reason: 'test',
    })
    const r = await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(r.rebuildsDrained).toBe(1)
    expect(await cellUsd(inRange, 'claude-code')).toBe(11)
    expect(await cellUsd(outOfRange, 'claude-code')).toBe(999)
    const [state] = await t.client<{ future: boolean }[]>`
      SELECT rebuilt_at > now() + interval '1 minute' AS future FROM usage_rollup_slice
       WHERE day = ${inRange}::date AND tool = 'claude-code'`
    expect(state?.future).toBe(true)

    await requestRollupRebuild(t.db, {
      dedupeKey: 'test-672:few',
      people: [tmB],
      firstDay: outOfRange,
      lastDay: outOfRange,
      tool: null,
      reason: 'test',
    })
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await cellUsd(outOfRange, 'claude-code')).toBe(12)
    expect(await pendingRebuilds()).toBe(0)
  })

  it('asking again under the same key widens the pending request and raises its generation', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const key = 'test-672:merge'
    const read = async () => {
      const [row] = await t.client<
        { people: string[] | null; first_day: string; last_day: string; tool: string | null; generation: string }[]
      >`
        SELECT people::text[] AS people, first_day::text AS first_day, last_day::text AS last_day, tool,
               generation::text AS generation
          FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
      return row!
    }
    await requestRollupRebuild(t.db, { dedupeKey: key, people: [tmA], firstDay: '2026-04-10', lastDay: '2026-04-12', tool: 'claude-code', reason: 'one' })
    expect(await read()).toEqual({ people: [tmA], first_day: '2026-04-10', last_day: '2026-04-12', tool: 'claude-code', generation: '1' })

    await requestRollupRebuild(t.db, { dedupeKey: key, people: [tmB, tmA], firstDay: '2026-04-08', lastDay: '2026-04-11', tool: 'copilot-cli', reason: 'two' })
    const merged = await read()
    expect([...merged.people!].sort()).toEqual([tmA, tmB].sort())
    expect(merged).toMatchObject({ first_day: '2026-04-08', last_day: '2026-04-12', tool: null, generation: '2' })

    await requestRollupRebuild(t.db, { dedupeKey: key, people: null, firstDay: '2026-04-09', lastDay: '2026-04-09', tool: null, reason: 'three' })
    expect(await read()).toMatchObject({ people: null, first_day: '2026-04-08', last_day: '2026-04-12', generation: '3' })

    await requestRollupRebuild(t.db, { dedupeKey: 'test-672:nobody', people: [], firstDay: '2026-04-09', lastDay: '2026-04-09', tool: null, reason: 'none' })
    const [nobody] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_rebuild WHERE dedupe_key = 'test-672:nobody'`
    expect(nobody!.n).toBe(0)

    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
  })

  it('a request for everyone that outlasts one run resumes where it stopped, and is cleared at the end', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const key = 'test-672:everyone'
    await sessionRow('2026-04-03', 'claude-code', 21, 'conv-672-early')
    await sessionRow('2026-04-24', 'claude-code', 22, 'conv-672-late')
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    await settle('2026-04-03')
    await settle('2026-04-24')
    await t.client`UPDATE usage_rollup_daily SET cost_usd = 999
      WHERE teammate_id = ${tmB}::uuid AND day IN ('2026-04-03'::date, '2026-04-24'::date)`

    await requestRollupRebuild(t.db, { dedupeKey: key, people: null, firstDay: '2026-04-01', lastDay: '2026-04-25', tool: null, reason: 'test' })
    const firstDay = async (): Promise<string | null> => {
      const [row] = await t.client<{ d: string }[]>`
        SELECT first_day::text AS d FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
      return row?.d ?? null
    }
    const capped = { wideHourUtc: 24, maxChunksPerRun: 2, retagLookbackDays: 0 }
    const run1 = await runUsageRollup(t.db, capped)
    expect(run1.rebuildsDrained).toBe(0)
    expect(await firstDay()).toBe('2026-04-11')
    expect(await cellUsd('2026-04-03', 'claude-code')).toBe(21)
    expect(await cellUsd('2026-04-24', 'claude-code')).toBe(999)

    await runUsageRollup(t.db, capped)
    expect(await firstDay()).toBe('2026-04-21')

    const run3 = await runUsageRollup(t.db, capped)
    expect(run3.rebuildsDrained).toBe(1)
    expect(await firstDay()).toBeNull()
    expect(await cellUsd('2026-04-24', 'claude-code')).toBe(22)
    const [stamped] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_slice
       WHERE tool = '' AND day >= '2026-04-01'::date AND day <= '2026-04-25'::date
         AND rebuilt_at > now() - interval '5 minutes'`
    expect(stamped!.n).toBe(25)
  })

  it('a request made WHILE a long rebuild runs sends it back to that request\'s first day, not to the start', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const key = 'test-672:rewind'
    await requestRollupRebuild(t.db, { dedupeKey: key, people: null, firstDay: '2026-03-01', lastDay: '2026-03-25', tool: null, reason: 'test' })
    const firstDay = async (): Promise<string | null> => {
      const [row] = await t.client<{ d: string }[]>`
        SELECT first_day::text AS d FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
      return row?.d ?? null
    }
    const capped = { wideHourUtc: 24, maxChunksPerRun: 2, retagLookbackDays: 0 }

    await t.client.unsafe(`CREATE FUNCTION url_ask_again() RETURNS trigger AS $$
      BEGIN
        UPDATE usage_rollup_rebuild SET rewind_day = '2026-03-05' WHERE dedupe_key = '${key}';
        RETURN NULL;
      END $$ LANGUAGE plpgsql`)
    await t.client`CREATE TRIGGER url_ask_again_trg AFTER INSERT OR UPDATE ON usage_rollup_slice
      FOR EACH STATEMENT EXECUTE FUNCTION url_ask_again()`
    try {
      await runUsageRollup(t.db, capped)
    } finally {
      await t.client`DROP TRIGGER url_ask_again_trg ON usage_rollup_slice`
      await t.client`DROP FUNCTION url_ask_again()`
    }
    expect(await firstDay()).toBe('2026-03-05')

    await runUsageRollup(t.db, capped)
    expect(await firstDay()).toBe('2026-03-15')
    await runUsageRollup(t.db, capped)
    const last = await runUsageRollup(t.db, capped)
    expect(last.rebuildsDrained).toBe(1)
    expect(await firstDay()).toBeNull()
  })

  it('requestRollupRebuild notes the earliest day asked for since the request was picked up', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const key = 'test-672:rewind-field'
    const rewind = async (): Promise<string | null> => {
      const [row] = await t.client<{ d: string | null }[]>`
        SELECT rewind_day::text AS d FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
      return row?.d ?? null
    }
    await requestRollupRebuild(t.db, { dedupeKey: key, people: null, firstDay: '2026-03-10', lastDay: '2026-03-20', tool: null, reason: 'one' })
    expect(await rewind()).toBeNull()
    await requestRollupRebuild(t.db, { dedupeKey: key, people: null, firstDay: '2026-03-14', lastDay: '2026-03-15', tool: null, reason: 'two' })
    expect(await rewind()).toBe('2026-03-14')
    await requestRollupRebuild(t.db, { dedupeKey: key, people: null, firstDay: '2026-03-12', lastDay: '2026-03-12', tool: null, reason: 'three' })
    expect(await rewind()).toBe('2026-03-12')
    await requestRollupRebuild(t.db, { dedupeKey: key, people: null, firstDay: '2026-03-18', lastDay: '2026-03-18', tool: null, reason: 'four' })
    expect(await rewind()).toBe('2026-03-12')
    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
  })

  it('a day with several tools written is rebuilt whole', async () => {
    const day = '2026-03-28'
    await sessionRow(day, 'claude-code', 1, 'conv-672-three-a')
    await sessionRow(day, 'copilot-cli', 2, 'conv-672-three-b')
    await sessionRow(day, 'another-tool', 3, 'conv-672-three-c')
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await sliceStamp(day, '')).not.toBeNull()
    expect(await sliceStamp(day, 'claude-code')).toBeNull()
    expect(await cellUsd(day, 'claude-code')).toBe(1)
    expect(await cellUsd(day, 'copilot-cli')).toBe(2)
    expect(await cellUsd(day, 'another-tool')).toBe(3)
  })

  it('a waiting rebuild request is served even when signalled slices fill the run', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    for (let d = 1; d <= 25; d++) {
      await sessionRow(`2025-11-${String(d).padStart(2, '0')}`, 'claude-code', 1, `conv-672-fill-${d}`)
    }
    const day = '2026-05-16'
    await sessionRow(day, 'claude-code', 4, 'conv-672-reserved')
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    await settle(day)
    await t.client`UPDATE usage_rollup_daily SET cost_usd = 999
      WHERE teammate_id = ${tmB}::uuid AND day = ${day}::date AND tool = 'claude-code'`
    await requestRollupRebuild(t.db, {
      dedupeKey: 'test-672:reserved',
      people: [tmB],
      firstDay: day,
      lastDay: day,
      tool: 'claude-code',
      reason: 'test',
    })
    const r = await runUsageRollup(t.db, { wideHourUtc: 24, maxChunksPerRun: 2 })
    expect(r.slicesRecomputed + r.daysRecomputed).toBeLessThanOrEqual(10)
    expect(r.rebuildsDrained).toBe(1)
    expect(await cellUsd(day, 'claude-code')).toBe(4)
  })

  it('leaves the rollup equal to the view', async () => {
    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() - interval '1 hour', sessions_at = now() - interval '1 hour'
      WHERE rebuilt_at > now() OR sessions_at > now()`
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await dimIdentityDiff()).toBe(0)
  })

  it('a write that capped runs left untaken is still rebuilt days later (issue 795)', async () => {
    const { requestRollupRebuild } = await import('../../../server/usage/rollup-rebuild')
    const day = '2026-05-12'
    await sessionRow(day, 'claude-code', 2, 'conv-795-first')
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    expect(await cellUsd(day, 'claude-code')).toBe(2)

    await sessionRow(day, 'claude-code', 7, 'conv-795-late')
    await t.client`UPDATE attribution_record SET ts_recorded = now() - interval '10 days'
      WHERE claude_session_id = 'conv-795-first'`
    await t.client`UPDATE attribution_record SET ts_recorded = now() - interval '4 days'
      WHERE claude_session_id = 'conv-795-late'`
    await t.client`UPDATE usage_rollup_slice
      SET rebuilt_at = now() - interval '5 days', sessions_at = now() - interval '5 days'
      WHERE day = ${day}::date`
    const addRun = (ago: string, deferred: boolean) =>
      t.client`INSERT INTO worker_run (worker_name, started_at, finished_at, status, result)
        VALUES ('usage-rollup', now() - ${ago}::interval, now() - ${ago}::interval, 'success',
                ${JSON.stringify({ slicesDeferred: deferred })}::jsonb)`
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    try {
      await addRun('6 days', false)
      await addRun('3 days', true)
      await addRun('1 day', true)
      await runUsageRollup(t.db, { wideHourUtc: 24 })
      expect(await cellUsd(day, 'claude-code')).toBe(9)
    } finally {
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
      await t.client`DELETE FROM attribution_record WHERE claude_session_id IN ('conv-795-first', 'conv-795-late')`
      await requestRollupRebuild(t.db, {
        dedupeKey: 'test-795:cleanup', people: null, firstDay: day, lastDay: day,
        tool: 'claude-code', reason: 'test: clean up',
      })
      await runUsageRollup(t.db, { wideHourUtc: 24 })
    }
  })
})

describe('usage-rollup — NULL and empty-string identity_state collapse to ONE cell (0138 arbiter agreement)', () => {
  it('two source rows identical in all dims except NULL vs empty-string land as a single NULL-state cell', async () => {
    const day = '2026-03-15'
    for (const [conv, identity] of [
      ['conv-url-nullif-a', null],
      ['conv-url-nullif-b', ''],
    ] as const) {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
           tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state)
        VALUES (${instB}::uuid, ${tmB}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
                'claude-code', 'claude-sonnet-4-6', 'input', 2000, 6, 'tier-1', 'estimated',
                (${day}::date::timestamp AT TIME ZONE 'UTC') + interval '9 hours', ${conv}, ${identity})`
    }

    await runUsageRollup(t.db)
    const cells = await t.client<
      { identity_state: string | null; record_count: number; cost_usd: string }[]
    >`
      SELECT identity_state, record_count, cost_usd::text
      FROM usage_rollup_daily WHERE day = ${day}::date AND teammate_id = ${tmB}::uuid`
    expect(cells.length).toBe(1)
    expect(cells[0]!.identity_state).toBeNull()
    expect(cells[0]!.record_count).toBe(2)
    expect(Number(cells[0]!.cost_usd)).toBe(12)
    expect(await dimIdentityDiff()).toBe(0)
    expect(await identityStateFootingDiff()).toBe(0)
  })

  it('a stamp fixed BEFORE the capture still advances past it', async () => {
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
      VALUES (${tmB}::uuid, statement_timestamp())`
    const [captured] = await t.client<{ at: string }[]>`
      SELECT requested_at::text AS at FROM usage_rollup_refresh WHERE teammate_id = ${tmB}::uuid`

    await t.client`INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
      VALUES (${tmB}::uuid, ${captured!.at}::timestamptz - interval '5 seconds')
      ON CONFLICT (teammate_id) DO UPDATE
        SET requested_at = GREATEST(
              usage_rollup_refresh.requested_at + interval '1 microsecond',
              ${captured!.at}::timestamptz - interval '5 seconds')`

    const [after] = await t.client<{ at: string }[]>`
      SELECT requested_at::text AS at FROM usage_rollup_refresh WHERE teammate_id = ${tmB}::uuid`
    expect(
      after!.at > captured!.at,
      'a re-request with a stale statement time left the stamp at the captured value',
    ).toBe(true)

    await consumeRefreshRequest(t.db, { teammate_id: tmB, requested_at: captured!.at })
    const [left] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM usage_rollup_refresh WHERE teammate_id = ${tmB}::uuid`
    expect(left!.n, 'the drain consumed a request whose work it never did').toBe(1)
    await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id = ${tmB}::uuid`
  })
})

describe('usage-rollup: a split counts each source record once (issue 676)', () => {
  const totals = async () => {
    const [row] = await t.client<{ usd: string; records: number; cells: number; projects: number }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd, COALESCE(SUM(record_count), 0)::int AS records,
             COUNT(*)::int AS cells, COUNT(DISTINCT project_id)::int AS projects
        FROM usage_rollup_daily WHERE teammate_id = ${tmA}::uuid`
    return row!
  }

  it('a 60/40 assignment adds cells for the second project and keeps the money and the record count', async () => {
    const c = t.client
    await runUsageRollup(t.db, { wideHourUtc: 24 })
    const before = await totals()
    expect(before.records).toBeGreaterThan(0)

    const project = async (code: string): Promise<string> => {
      const [r] = await c<{ id: string }[]>`
        INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
        VALUES (${code}, ${'h-' + code}, ${code}, 'internal', ${regionId}::uuid, ${unitId}::uuid)
        RETURNING id::text AS id`
      return r!.id
    }
    const big = await project('URL-SPLIT-60')
    const small = await project('URL-SPLIT-40')
    await c`
      INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)
      ON CONFLICT (key) DO UPDATE SET ai_budget = true`
    await c.begin(async (tx) => {
      const [a] = await tx<{ id: string }[]>`
        INSERT INTO usage_assignment (status, created_by, from_day)
        VALUES ('active', ${tmB}::uuid, '2026-09-01'::date) RETURNING id::text AS id`
      await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct)
        VALUES (${a!.id}::uuid, ${big}::uuid, 60), (${a!.id}::uuid, ${small}::uuid, 40)`
      await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${tmA}::uuid)`
      await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
      await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
      await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
    })
    for (let i = 0; i < 20; i++) {
      await runUsageRollup(t.db, { wideHourUtc: 24 })
      const [left] = await c<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM usage_rollup_rebuild`
      if (left!.n === 0) break
    }

    const after = await totals()
    const [split] = await c<{ big: string; small: string }[]>`
      SELECT COALESCE(SUM(cost_usd) FILTER (WHERE project_id = ${big}::uuid), 0)::text AS big,
             COALESCE(SUM(cost_usd) FILTER (WHERE project_id = ${small}::uuid), 0)::text AS small
        FROM usage_rollup_daily WHERE teammate_id = ${tmA}::uuid`
    expect(Number(split!.small)).toBeGreaterThan(0)
    expect(Number(split!.big)).toBeGreaterThan(Number(split!.small))
    expect(after.projects).toBeGreaterThanOrEqual(2)
    expect(after.cells).toBeGreaterThan(before.cells)
    expect(Number(after.usd)).toBeCloseTo(Number(before.usd), 6)
    expect(after.records).toBe(before.records)
    const f = await footing()
    expect(f.r_n).toBe(f.v_n)
    expect(f.r_usd).toBe(f.v_usd)
    expect(await dimIdentityDiff()).toBe(0)
    expect(await identityStateFootingDiff()).toBe(0)
  })
})

describe('usage-rollup — a capped run does not move the scan start (issue 795)', () => {
  const sinceDaysAgo = async (): Promise<number> => {
    const [row] = [...(await t.db.execute<{ days: string }>(sql`
      SELECT (EXTRACT(EPOCH FROM (now() - ${rollupLookbackSinceSql()})) / 86400.0)::text AS days`))]
    return Number(row!.days)
  }
  const addRun = (ago: string, result: Record<string, unknown>) =>
    t.client`INSERT INTO worker_run (worker_name, started_at, finished_at, status, result)
      VALUES ('usage-rollup', now() - ${ago}::interval, now() - ${ago}::interval, 'success', ${JSON.stringify(result)}::jsonb)`

  it('scans back to the last run that took every slice, however many capped runs came after it', async () => {
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    try {
      expect(await sinceDaysAgo()).toBeCloseTo(2, 3)

      await addRun('4 days', { slicesDeferred: true })
      expect(await sinceDaysAgo()).toBeCloseTo(5, 3)

      await addRun('5 days', { slicesDeferred: false })
      for (const ago of ['3 days', '1 day', '10 minutes']) await addRun(ago, { slicesDeferred: true })
      expect(await sinceDaysAgo()).toBeCloseTo(6, 3)

      await addRun('2 hours', {})
      expect(await sinceDaysAgo()).toBeGreaterThan(2 - 0.001)
      expect(await sinceDaysAgo()).toBeLessThan(2 + 0.001)

      await addRun('1 minute', { slicesDeferred: false })
      expect(await sinceDaysAgo()).toBeCloseTo(2, 3)
    } finally {
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    }
  })
})
