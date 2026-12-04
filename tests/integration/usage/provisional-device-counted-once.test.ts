// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { confirmProvisionalInstance } from '../../../server/auth/confirm-instance'
import { runUsageRollup } from '../../../server/workers/usage-rollup'
import { drainUnaccountedRecomputeRequests } from '../../../server/usage/unaccounted-recompute'

let t: TestDb
let regionId = ''
let unitId = ''
let realId = ''
let shadowId = ''
let instanceId = ''

const EMAIL = 'device-person@x.test'

function utcDay(daysAgo: number): string {
  const d = new Date(Date.UTC(2000, 0, 1))
  const now = new Date()
  d.setUTCFullYear(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo)
  return d.toISOString().slice(0, 10)
}

const D_OLD = utcDay(60)
const D_NONE = utcDay(20)
const D_RECENT = utcDay(1)
const FIRST = D_OLD
const LAST = D_RECENT

const RELATIONS = [
  { name: 'v_complete_usage', day: sql_day('ts_event'), counted: false },
  { name: 'v_complete_usage_current', day: sql_day('ts_event'), counted: false },
  { name: 'v_resolved_usage', day: sql_day('ts_event'), counted: true },
  { name: 'v_resolved_usage_current', day: sql_day('ts_event'), counted: true },
  { name: 'usage_rollup_daily', day: 'day', counted: true },
  { name: 'v_usage_rollup_current', day: 'day', counted: true },
] as const

function sql_day(col: string): string {
  return `(${col} AT TIME ZONE 'UTC')::date`
}

async function totalsByDay(relation: string, dayExpr: string): Promise<Record<string, number>> {
  const rows = await t.client.unsafe<{ day: string; usd: string }[]>(
    `SELECT to_char(${dayExpr}, 'YYYY-MM-DD') AS day, SUM(cost_usd)::text AS usd
       FROM ${relation}
      WHERE ${dayExpr} BETWEEN '${FIRST}'::date AND '${LAST}'::date
      GROUP BY 1`,
  )
  return Object.fromEntries(rows.map((r) => [r.day, Number(r.usd)]))
}

async function settleRollup(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const r = await runUsageRollup(t.db, { forceWide: true, retagLookbackDays: 2 })
    if (r.backfillComplete) break
  }
  await runUsageRollup(t.db, { retagLookbackDays: 2 })
}

async function expectCountedOnce(confirmed: boolean): Promise<void> {
  for (const rel of RELATIONS) {
    const byDay = await totalsByDay(rel.name, rel.day)
    expect({ relation: rel.name, byDay }).toEqual({
      relation: rel.name,
      byDay: rel.counted && !confirmed ? { [D_OLD]: 10, [D_RECENT]: 10 } : { [D_OLD]: 10, [D_NONE]: 3, [D_RECENT]: 12 },
    })
  }
}

beforeAll(async () => {
  t = await startTestDb()

  await t.client`INSERT INTO region (code, display_name) VALUES ('pd', 'Provisional Region')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='pd'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'pd'::ltree, 'pd', 'PD', 'practice', true)`
  ;[{ id: unitId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='pd'`

  ;[{ id: realId }] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-pd-real', ${EMAIL}, 'Device Person', ${regionId}::uuid, ${unitId}::uuid)
    RETURNING id::text AS id`
  ;[{ id: shadowId }] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, provisional)
    VALUES ('provisional:pd-shadow', ${EMAIL}, ${EMAIL}, 'developer', ${regionId}::uuid, ${unitId}::uuid, true)
    RETURNING id::text AS id`
  ;[{ id: instanceId }] = await t.client<{ id: string }[]>`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id,
       attestation_state, identity_state, claimed_email)
    VALUES (gen_random_uuid(), 'provisional:pd-shadow', ${shadowId}::uuid, 'claude-code',
            ${regionId}::uuid, ${unitId}::uuid, 'unassigned', 'provisional', ${EMAIL})
    RETURNING instance_id::text AS id`

  const session = async (day: string, cost: number, lane = 'provider-billed') => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state, billing_lane)
      VALUES (${instanceId}::uuid, ${shadowId}::uuid, ${regionId}::uuid, ${unitId}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated',
              (${day}::date + time '12:00') AT TIME ZONE 'UTC', ${'conv-' + day + '-' + lane}, 'provisional', ${lane})`
  }
  await session(D_OLD, 4)
  await session(D_NONE, 3)
  await session(D_RECENT, 4)
  await session(D_RECENT, 2, 'self-billed')

  const providerDay = async (day: string, cost: number) => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      VALUES (${realId}::uuid, ${day}::date, 'claude-code', 1000, 1000, ${cost}, 'anthropic-analytics-api')`
  }
  await providerDay(D_OLD, 10)
  await providerDay(D_RECENT, 10)

  await reconcileUnaccountedUsage(t.db, { startDate: FIRST, endDate: LAST })
  await settleRollup()
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('#678 a company-enrolled device is counted once', () => {
  it('before confirm: the provider day is the count; provisional sessions add to no total', async () => {
    const [rest] = await t.client<{ usd: string }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM unaccounted_usage WHERE teammate_id = ${realId}::uuid`
    expect(Number(rest!.usd)).toBe(20)
    await expectCountedOnce(false)
  })

  it('before confirm: what stays provisional is the session with no provider day and the self-billed use', async () => {
    const rows = await t.client<{ day: string; identity_state: string; usd: string }[]>`
      SELECT to_char((ts_event AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, identity_state,
             SUM(cost_usd)::text AS usd
        FROM v_complete_usage
       WHERE teammate_id = ${shadowId}::uuid GROUP BY 1, 2 ORDER BY 1`
    expect(rows.map((r) => [r.day, r.identity_state, Number(r.usd)])).toEqual([
      [D_NONE, 'provisional', 3],
      [D_RECENT, 'provisional', 2],
    ])
  })

  it('after confirm: no double count, including the day older than the 35-day reconcile window', async () => {
    await t.db.transaction(async (outer) => {
      await outer.execute(sql`SELECT pg_sleep(1.5)`)
      await confirmProvisionalInstance(outer as never, {
        realTeammateId: realId,
        realTeammateEmail: EMAIL,
        instanceId,
      })
      const [stamp] = [...(await outer.execute<{ stale: number; moved: number }>(sql`
        SELECT COUNT(*) FILTER (WHERE ts_recorded < now() + interval '1 second')::int AS stale, COUNT(*)::int AS moved
          FROM attribution_record WHERE instance_id = ${instanceId}::uuid AND teammate_id = ${realId}::uuid`))]
      expect(stamp!.moved).toBeGreaterThan(0)
      expect(stamp!.stale, 'a moved row still carries the transaction start, which the rollup gate can count as already taken').toBe(0)
    })

    const rest = await t.client<{ day: string; usd: string }[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, cost_usd::text AS usd
        FROM unaccounted_usage WHERE teammate_id = ${realId}::uuid ORDER BY day`
    expect(rest.map((r) => [r.day, Number(r.usd)])).toEqual([
      [D_OLD, 6],
      [D_RECENT, 6],
    ])

    const [request] = await t.client<{ first_day: string; last_day: string }[]>`
      SELECT to_char(first_day, 'YYYY-MM-DD') AS first_day, to_char(last_day, 'YYYY-MM-DD') AS last_day
        FROM unaccounted_recompute_request WHERE teammate_id = ${realId}::uuid`
    expect(request).toEqual({ first_day: FIRST, last_day: LAST })

    await settleRollup()
    await expectCountedOnce(true)

    const states = await t.client<{ identity_state: string }[]>`
      SELECT DISTINCT identity_state FROM v_complete_usage WHERE teammate_id = ${shadowId}::uuid`
    expect(states).toEqual([])
  })

  it("the worker's drain corrects a stale overwrite of an old day and then clears the request", async () => {
    await t.client`UPDATE unaccounted_usage SET cost_usd = 10, computed_at = now()
                    WHERE teammate_id = ${realId}::uuid AND day = ${D_OLD}::date`
    await settleRollup()
    const [stale] = await t.client<{ usd: string }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM usage_rollup_daily WHERE day = ${D_OLD}::date`
    expect(Number(stale!.usd)).toBe(14)

    await t.client`UPDATE attribution_record SET ts_recorded = now() - interval '30 days'
                    WHERE instance_id = ${instanceId}::uuid`
    await t.client`UPDATE unaccounted_usage SET computed_at = now() - interval '30 days'
                    WHERE teammate_id = ${realId}::uuid`

    const r = await drainUnaccountedRecomputeRequests(t.db)
    expect(r).toEqual({ drained: 1, failed: 0 })

    const [old] = await t.client<{ usd: string }[]>`
      SELECT cost_usd::text AS usd FROM unaccounted_usage
       WHERE teammate_id = ${realId}::uuid AND day = ${D_OLD}::date`
    expect(Number(old!.usd)).toBe(6)
    const [left] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM unaccounted_recompute_request`
    expect(Number(left!.n)).toBe(0)

    await settleRollup()
    await expectCountedOnce(true)
  })

  it('a stand-in is hidden only while a provider day backs the person, even with a zero rest-of-day row', async () => {
    const D_ORPHAN = utcDay(70)
    const [{ id: shadow2 }] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, provisional)
      VALUES ('provisional:pd-shadow-2', ${EMAIL}, ${EMAIL}, 'developer', ${regionId}::uuid, ${unitId}::uuid, true)
      RETURNING id::text AS id`
    const [{ id: inst2 }] = await t.client<{ id: string }[]>`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id,
         attestation_state, identity_state, claimed_email)
      VALUES (gen_random_uuid(), 'provisional:pd-shadow-2', ${shadow2}::uuid, 'claude-code',
              ${regionId}::uuid, ${unitId}::uuid, 'unassigned', 'provisional', ${EMAIL})
      RETURNING instance_id::text AS id`
    const ledger = async (inst: string, who: string, cost: number, state: string, conv: string) => {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
           fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state, billing_lane)
        VALUES (${inst}::uuid, ${who}::uuid, ${regionId}::uuid, ${unitId}::uuid,
                'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated',
                (${D_ORPHAN}::date + time '12:00') AT TIME ZONE 'UTC', ${conv}, ${state}, 'provider-billed')`
    }
    await ledger(instanceId, realId, 5, 'confirmed', 'conv-orphan-own')
    await ledger(inst2, shadow2, 2, 'provisional', 'conv-orphan-device')
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      VALUES (${realId}::uuid, ${D_ORPHAN}::date, 'claude-code', 1000, 1000, 5, 'anthropic-analytics-api')`
    await reconcileUnaccountedUsage(t.db, { startDate: D_ORPHAN, endDate: D_ORPHAN })

    const [rest] = await t.client<{ usd: string }[]>`
      SELECT cost_usd::text AS usd FROM unaccounted_usage
       WHERE teammate_id = ${realId}::uuid AND day = ${D_ORPHAN}::date`
    expect(Number(rest!.usd)).toBe(0)

    const dayTotal = async () => {
      const [r] = await t.client<{ usd: string | null }[]>`
        SELECT SUM(cost_usd)::text AS usd FROM v_complete_usage
         WHERE (ts_event AT TIME ZONE 'UTC')::date = ${D_ORPHAN}::date`
      return Number(r!.usd ?? 0)
    }
    expect(await dayTotal()).toBe(5)

    await t.client`UPDATE unaccounted_usage SET dismissed_at = now()
                    WHERE teammate_id = ${realId}::uuid AND day = ${D_ORPHAN}::date`
    await t.client`DELETE FROM actual_spend WHERE teammate_id = ${realId}::uuid AND date = ${D_ORPHAN}::date`
    await reconcileUnaccountedUsage(t.db, { startDate: D_ORPHAN, endDate: D_ORPHAN })
    const [kept] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM unaccounted_usage
       WHERE teammate_id = ${realId}::uuid AND day = ${D_ORPHAN}::date`
    expect(Number(kept!.n)).toBe(1)
    expect(await dayTotal()).toBe(7)
  })
})
