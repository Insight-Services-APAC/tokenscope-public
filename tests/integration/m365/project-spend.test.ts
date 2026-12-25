// @vitest-environment node
import { sql } from 'drizzle-orm'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { completeOneProjectSpend } from '../../../server/usage/complete-spend'
import { archivedThroughOnce, spendModelMix } from '../../../server/usage/spend'
import { resolveServerClock } from '../../../shared/reports/clock'
import { m365ProjectSessions } from '../../../server/usage/m365-project-sessions'
import { m365IncompleteNote } from '../../../shared/usage/microsoft-surface'
import { runBudgetAlert } from '../../../server/workers/budget-alert'
import { runVelocityWatch } from '../../../server/workers/velocity-watch'
import { isoWeekStartUtc } from '../../../server/utils/period'
import { PREVIEW_CHANGE_HANDLERS } from '../../../server/preview/off-handlers'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { fetchCostCentreCards } from '../../../server/reporting/cost-centres'
import { requestM365Rebuild } from '../../../server/m365/people'

let t: TestDb
const REGION = '9a1e0000-0000-4000-8000-0000000007a1'
const UNIT = '9a1e0000-0000-4000-8000-0000000007b1'
const ANNA = '9a1e0000-0000-4000-8000-0000000007c1'
const PROJECT = '9a1e0000-0000-4000-8000-0000000007d1'
const S_TAGGED = '9a1e0000-0000-4000-8000-0000000007e1'
const S_TIMELESS = '9a1e0000-0000-4000-8000-0000000007e2'
const S_OVERRUN = '9a1e0000-0000-4000-8000-0000000007e3'

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}
const D1 = day(-5)
const D3 = day(-3)
const window = { startIso: `${D1}T00:00:00.000Z`, endIso: `${day(-1)}T00:00:00.000Z` }
const monthOf = (d: string) => `${d.slice(0, 7)}-01`

async function setSwitch(on: boolean) {
  await t.client`UPDATE preview_feature_setting SET m365_copilot = ${on} WHERE key = 'policy'`
}
async function price(usd: number | null) {
  await t.client`DELETE FROM m365_price`
  if (usd !== null) {
    await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', ${monthOf(D1)}::date - interval '1 month', ${usd})`
  }
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'ps', 'Ps')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES (${UNIT}::uuid, ${REGION}::uuid, 'ps.svc', 'ps-svc', 'Ps unit', 'bu', true)`
  await c`INSERT INTO teammate (id, entra_oid, email, role, region_id, org_unit_id, signed_in_at)
          VALUES (${ANNA}::uuid, 'oid-ps-anna', 'ps-anna@x.test', 'developer', ${REGION}::uuid, ${UNIT}::uuid, now())`
  await c`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
          VALUES (${PROJECT}::uuid, 'PS-P', 'h-ps-p', 'Ps project', 'billable', ${REGION}::uuid, ${UNIT}::uuid)`
  await c`INSERT INTO m365_user_day (day, state) VALUES (${D1}::date, 'complete'), (${D3}::date, 'complete')`
  await c`INSERT INTO m365_person_day (teammate_id, day, credits, region_id, org_unit_id, cost_owning_unit_id) VALUES
          (${ANNA}::uuid, ${D1}::date, 5000, ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid),
          (${ANNA}::uuid, ${D3}::date, 700, ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid)`
  await c`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, overrun) VALUES
          (${ANNA}::uuid, ${D1}::date, 'done', 5000, ARRAY['oid-ps-anna'], false),
          (${ANNA}::uuid, ${D3}::date, 'done', 700, ARRAY['oid-ps-anna'], true)`
  await c`INSERT INTO m365_session (id, teammate_id, day, ms_row_id, credits, first_at, last_at, project_id, project_basis) VALUES
          (${S_TAGGED}::uuid, ${ANNA}::uuid, ${D1}::date, 'r1', 3000, ${`${D1}T09:00:00Z`}::timestamptz, ${`${D1}T10:00:00Z`}::timestamptz, ${PROJECT}::uuid, 'person-tag'),
          (${S_TIMELESS}::uuid, ${ANNA}::uuid, ${D1}::date, 'r2', 1000, NULL, NULL, ${PROJECT}::uuid, 'person-tag'),
          (${S_OVERRUN}::uuid, ${ANNA}::uuid, ${D3}::date, 'r3', 700, NULL, NULL, ${PROJECT}::uuid, 'person-tag')`
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await setSwitch(true)
  await price(0.01)
})

describe('Microsoft 365 Copilot on a project', () => {
  it('a tagged session raises the used budget by exactly its dollars (4000 credits at $0.01)', async () => {
    const spend = await completeOneProjectSpend(t.db, PROJECT, window)
    expect(spend.costUsd).toBeCloseTo(40, 6)
    expect(spend.m365?.credits).toBe(4000)
    expect(spend.m365?.unpricedMonths).toEqual([])
  })

  it('a month with no price keeps the credits and says dollars are incomplete, not a smaller number', async () => {
    await price(null)
    const spend = await completeOneProjectSpend(t.db, PROJECT, window)
    expect(spend.m365?.credits).toBe(4000)
    expect(spend.m365?.unpricedCredits).toBe(4000)
    expect(m365IncompleteNote(spend.m365?.unpricedMonths)).toBe(`dollars incomplete: no credit price for ${D1.slice(0, 7)}`)
  })

  it('the model row of Microsoft usage names its source, which marks it a floor in a month with no price', async () => {
    const mix = async () =>
      (await spendModelMix(t.db, { scope: { projectIds: [PROJECT] }, window, clock: resolveServerClock(new Date()), archivedThrough: archivedThroughOnce(t.db) })).rows
    await price(null)
    expect((await mix()).map((r) => [r.usd, r.sources])).toEqual([[0, ['m365-copilot']]])
  })

  it('the top sessions are the tagged kept ones, biggest first, an unreported time stays null, an overrun day is left out', async () => {
    const rows = await m365ProjectSessions(t.db, PROJECT, window)
    expect(rows.map((r) => r.credits)).toEqual([3000, 1000])
    expect(rows[0]!.firstAt).toBe(`${D1}T09:00:00Z`)
    expect(rows[0]!.usd).toBeCloseTo(30, 6)
    expect(rows[1]!.firstAt).toBeNull()
  })

  it('an unpriced month gives sessions with credits and no dollars', async () => {
    await price(null)
    const rows = await m365ProjectSessions(t.db, PROJECT, window)
    expect(rows[0]!.usd).toBeNull()
    expect(rows[0]!.credits).toBe(3000)
  })

  it('Microsoft is never chargeable: the billed lane holds nothing for it', async () => {
    const rows = await t.client`SELECT COALESCE(SUM(charge_usd), 0)::text AS n FROM v_finance_chargeback_month WHERE tool = 'm365-copilot'`
    expect(Number(rows[0]!.n)).toBe(0)
  })

  it('with the switch off the project carries no Microsoft figure and no sessions', async () => {
    await setSwitch(false)
    const spend = await completeOneProjectSpend(t.db, PROJECT, window)
    expect(spend.costUsd).toBe(0)
    expect(spend.m365).toBeUndefined()
    expect(await m365ProjectSessions(t.db, PROJECT, window)).toEqual([])
  })
})

describe('budget alerts on an incomplete total (spec D11)', () => {
  const now = new Date(`${D1}T23:00:00.000Z`)
  const openKinds = async () =>
    (await t.client<{ kind: string }[]>`
      SELECT kind FROM alert_condition WHERE project_id = ${PROJECT}::uuid AND cleared_at IS NULL ORDER BY kind`).map((r) => r.kind)

  it('is not evaluated while a month has no credit price, and an item it had stays as it was', async () => {
    await t.client`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
    const [{ id: auditId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
    await t.client`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
                   VALUES ('project', ${PROJECT}::uuid, 30, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`
    try {
      const priced = await runBudgetAlert(t.db as never, { now })
      expect(priced.alertsDispatched).toBe(1)
      expect(await openKinds()).toEqual(['over-budget'])

      await price(null)
      const unpriced = await runBudgetAlert(t.db as never, { now })
      expect(unpriced.incompleteSkipped).toBe(1)
      expect(unpriced.cleared).toBe(0)
      expect(await openKinds()).toEqual(['over-budget'])

      await t.client`
        INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, project_code_hash, raw_project_code, tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id)
        VALUES (${ANNA}::uuid, 'oid-ps-anna', ${ANNA}::uuid, 'h-ps-p', 'PS-P', 'claude-code', 'tok-ps', '2026-01-01', ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid)`
      await t.client`
        INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
                                        tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, source_run_id)
        VALUES (${ANNA}::uuid, 's-ps', ${ANNA}::uuid, ${PROJECT}::uuid, ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid,
                'claude-code', 'm', 'output', 1000, 45, 'tier-1', 'estimated', ${`${D1}T09:00:00Z`}::timestamptz, gen_random_uuid())`
      await runBudgetAlert(t.db as never, { now })
      const [over] = await t.client<{ facts: Record<string, unknown> }[]>`SELECT facts::jsonb AS facts FROM alert_condition WHERE project_id = ${PROJECT}::uuid AND kind = 'over-budget'`
      expect(over!.facts).toMatchObject({ atLeast: true, usedUsd: 45, overBy: 15 })
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 's-ps'`
      await t.client`DELETE FROM alert_condition WHERE project_id = ${PROJECT}::uuid`
      await t.client`DELETE FROM allocation WHERE scope_id = ${PROJECT}::uuid`
    }
  })
})

describe('the velocity warning on an incomplete total (spec D11)', () => {
  const now = new Date(`${D1}T23:00:00.000Z`)
  const key = `teammate-week:${ANNA}:${isoWeekStartUtc(now).toISOString().slice(0, 10)}`
  const open = async () =>
    (await t.client<{ n: number }[]>`
      SELECT count(*)::int AS n FROM alert_condition WHERE kind = 'velocity-warning' AND subject_key = ${key} AND cleared_at IS NULL`)[0]!.n

  it('leaves an open item as it was while a month has no price, and evaluates again once it has one', async () => {
    await t.client`INSERT INTO alert_condition (kind, subject_key, teammate_id, region_id, facts)
                   VALUES ('velocity-warning', ${key}, ${ANNA}::uuid, ${REGION}::uuid, '{"line": "seeded"}'::jsonb)`
    try {
      await price(null)
      await runVelocityWatch(t.db as never, { now })
      expect(await open()).toBe(1)
      await price(0.01)
      // why(invariant): a run's start is kept to the millisecond, so a second run in the same one would not see the item as older.
      await new Promise((r) => setTimeout(r, 5))
      await runVelocityWatch(t.db as never, { now })
      expect(await open()).toBe(0)
    } finally {
      await t.client`DELETE FROM alert_condition WHERE kind = 'velocity-warning' AND subject_key = ${key}`
    }
  })
})

describe('a Business Unit with Microsoft credits of an unpriced month (spec D11)', () => {
  const unit = { id: UNIT, code: 'ps-svc', displayName: 'Ps unit', regionId: REGION, regionCode: 'ps' }
  const card = async () =>
    (await t.db.transaction((tx) => fetchCostCentreCards(tx as never, [unit], window, null, { copilotChargeback: false }))).cards[0]!

  it('says the burn is incomplete and draws no status from it; priced, the reason goes', async () => {
    await price(null)
    await buildUsageRollup(t.db)
    const unpriced = await card()
    expect(unpriced.burnIncomplete).toMatch(/^Microsoft 365 Copilot dollars incomplete: no credit price for /)
    expect(unpriced.utilisation).toBeNull()
    expect(unpriced.forecast).toBeNull()

    await price(0.01)
    await t.db.transaction((tx) => requestM365Rebuild(tx as never, 'test: priced'))
    await buildUsageRollup(t.db)
    expect((await card()).burnIncomplete).toBeUndefined()
  })
})

describe('switching Microsoft 365 off (#709)', () => {
  it('removes Microsoft rows from the rollups in the same transaction, so no direct reader counts them', async () => {
    const m365Rows = async () =>
      (await t.client<{ n: number }[]>`
        SELECT ((SELECT count(*) FROM usage_rollup_daily WHERE tool = 'm365-copilot')
              + (SELECT count(*) FROM usage_unit_daily WHERE tool = 'm365-copilot'))::int AS n`)[0]!.n
    await price(0.01)
    await buildUsageRollup(t.db)
    expect(await m365Rows()).toBeGreaterThan(0)
    try {
      await t.db.transaction(async (tx) => {
        await tx.execute(sql`UPDATE preview_feature_setting SET m365_copilot = false`)
        await PREVIEW_CHANGE_HANDLERS['m365-copilot']!(tx as never, false)
      })
      expect(await m365Rows()).toBe(0)
    } finally {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
      await t.client`DELETE FROM usage_rollup_rebuild`
    }
  })
})
