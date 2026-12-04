// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, KO_NOW, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import rawHandler from '../../../server/api/v1/me/home.get'
import { resolveRollupGate } from '../../../server/usage/rollup-gate'
import { resolveServerClock } from '../../../shared/reports/clock'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'

let t: TestDb
let ids: KnownOutcomeIds

const handler = rawHandler as unknown as (event: unknown) => Promise<Record<string, unknown>>

function ev(session: Session) {
  const e = {
    method: 'GET',
    path: '/x',
    context: { params: {}, serverClock: resolveServerClock(KO_NOW) },
    node: {
      req: {
        method: 'GET',
        url: '/x',
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}

const alice = (): Session =>
  ({
    teammateId: ids.alice,
    email: 'alice@known.test',
    displayName: 'Alice',
    role: 'developer',
    regionId: ids.regionApac,
    orgPath: 'apac',
    issuedAt: KO_NOW.toISOString(),
  }) as unknown as Session

function figures(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(figures)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/_minutes_ago$/.test(k) || k === 'generated_at' || k === 'attribution_stall') continue
      out[k] = figures(v)
    }
    return out
  }
  return value
}

const month = (r: Record<string, unknown>) =>
  Number(r.total_cost_usd) + Number((r.unallocated as { total_cost_usd: string }).total_cost_usd)

const MONTH = { startIso: '2026-05-01T00:00:00.000Z', endIso: KO_NOW.toISOString() }
const gateOpen = async () => (await resolveRollupGate(t.db, MONTH, KO_NOW.toISOString(), ids.alice)) !== null
const openRun = () => t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  const inst = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
  for (const [at, cost] of [
    ['2026-05-15T09:00:00Z', 7],
    ['2026-05-14T09:00:00Z', 11],
    ['2026-04-25T09:00:00Z', 13],
    ['2026-05-04T09:00:00Z', 5],
    ['2026-05-04T15:00:00Z', 3],
  ] as const) {
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event,
         claude_session_id)
      VALUES (${inst[0]!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
              ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${ids.projScholarship}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1',
              'estimated', ${at}::timestamptz, ${'conv-home-' + at})`
  }
  await t.client`INSERT INTO personal_subscription_declaration
      (teammate_id, tool, subscription_type, monthly_cost_usd, declared_at)
    VALUES (${ids.alice}::uuid, 'claude-code', 'max', 200, '2026-05-04T12:00:00Z'::timestamptz)`
  await buildUsageRollup(t.db)
  await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', now()::text)
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'wide-through', ${KO_NOW.toISOString().slice(0, 10)}),
           ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await openRun()
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('GET /me/home reads settled days from the rollup (issue 751)', () => {
  it('with the gate open, every figure equals the live read', async () => {
    expect(await gateOpen(), 'the gate must be OPEN, or this compares live with live').toBe(true)
    const viaRollup = await handler(ev(alice()))
    expect(month(viaRollup), 'the fixture must give Home a month of spend').toBeGreaterThan(0)
    const [lane] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_resolved_usage
       WHERE teammate_id = ${ids.alice}::uuid AND tool = 'claude-code'
         AND ts_event >= '2026-05-04T12:00:00Z' AND ts_event < ${KO_NOW.toISOString()}::timestamptz`
    const declared = Number(
      (viaRollup.disclosure as { declared_personal_usage_usd: string }).declared_personal_usage_usd,
    )
    expect(declared, 'the declaration must claim usage, or the split proves nothing').toBeGreaterThan(0)
    expect(declared).toBeCloseTo(Number(lane!.usd), 2)

    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    try {
      expect(await gateOpen(), 'without a recent run the gate must shut').toBe(false)
      const live = await handler(ev(alice()))
      expect(figures(viaRollup)).toEqual(figures(live))
    } finally {
      await openRun()
    }
  })

  it('a declaration made TODAY counts today once, as the live read does', async () => {
    await t.client`UPDATE personal_subscription_declaration SET declared_at = '2026-05-15T06:00:00Z'
      WHERE teammate_id = ${ids.alice}::uuid AND tool = 'claude-code'`
    try {
      expect(await gateOpen()).toBe(true)
      const viaRollup = await handler(ev(alice()))
      const [lane] = await t.client<{ usd: string }[]>`
        SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_resolved_usage
         WHERE teammate_id = ${ids.alice}::uuid AND tool = 'claude-code'
           AND ts_event >= '2026-05-15T06:00:00Z' AND ts_event < ${KO_NOW.toISOString()}::timestamptz`
      const declared = Number(
        (viaRollup.disclosure as { declared_personal_usage_usd: string }).declared_personal_usage_usd,
      )
      expect(declared, 'today holds the fixture row at 09:00').toBeGreaterThan(0)
      expect(declared).toBeCloseTo(Number(lane!.usd), 2)
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
      try {
        expect(await gateOpen()).toBe(false)
        expect(figures(viaRollup)).toEqual(figures(await handler(ev(alice()))))
      } finally {
        await openRun()
      }
    } finally {
      await t.client`UPDATE personal_subscription_declaration SET declared_at = '2026-05-04T12:00:00Z'
        WHERE teammate_id = ${ids.alice}::uuid AND tool = 'claude-code'`
    }
  })

  it('a late write of her own to a settled day is read live from that day, and is in the figures at once', async () => {
    expect(await gateOpen()).toBe(true)
    const before = await handler(ev(alice()))
    const inst = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, ts_recorded,
         claude_session_id)
      VALUES (${inst[0]!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
              ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${ids.projScholarship}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, 41.25, 'tier-1',
              'estimated', '2026-05-10T09:00:00Z'::timestamptz, now(), 'conv-home-late')`
    try {
      const gate = await resolveRollupGate(t.db, MONTH, KO_NOW.toISOString(), ids.alice)
      expect(gate?.settledThrough, 'her own late write must move her boundary before that day').toBe('2026-05-09')
      const after = await handler(ev(alice()))
      expect(month(after)).toBeCloseTo(month(before) + 41.25, 2)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'conv-home-late'`
    }
  })
})
