// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import { grantReportAccess } from '../helpers/report-access'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import * as schema from '../../../drizzle/schema'
import { resetReportCache } from '../../../server/reporting/report-cache'
import { fetchProjectVelocities } from '../../../server/usage/consumption'
import { loadUnitUsageMonth } from '../../../server/ai-budget/unit-usage-forecast'
import { cardsToCsv, fetchCostCentreCards, summariseCostCentres } from '../../../server/reporting/cost-centres'
import { calendarMonthWindow } from '../../../server/utils/period'
import { runBudgetAlert } from '../../../server/workers/budget-alert'
import { runVelocityWatch } from '../../../server/workers/velocity-watch'
import { loadBudgetEndAlert } from '../../../server/projects/budget-end'
import { fetchRegionalExceptions } from '../../../server/reporting/regional'
import { previewSessionMove } from '../../../server/utils/tag-session'
import drillHandler from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import regionHandler from '../../../server/api/v1/reports/region/index.get'

// why(invariant): Codex usage on a model with no rate has no price, so every amount holding it is a floor: no forecast, change, share or average is made from it, and reaching a budget is still said.
const CLOCK = '2026-06-25T09:00:00Z'
const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const INSTANCE = U(900)
const ADMIN = U(1)
const PRICED = U(2)
const PARTLY = U(3)
const NOTHING = U(4)
const UNIT_PRICED = U(11)
const UNIT_PARTLY = U(12)
const UNIT_NOTHING = U(13)
const P_PRICED = U(21)
const P_PARTLY = U(22)
const P_NOTHING = U(23)
const P_OVER = U(24)
const P_END = U(25)

let t: TestDb
let regionId = ''
let seq = 0
const units = { [PRICED]: UNIT_PRICED, [PARTLY]: UNIT_PARTLY, [NOTHING]: UNIT_NOTHING } as Record<string, string>

async function record(teammateId: string, projectId: string | null, day: string, cost: string | null, conversation = `conv-awp-${seq + 1}`) {
  seq += 1
  const unpriced = cost === null
  const unit = units[teammateId]!
  await t.client`INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
       tokens, cost_usd, project_basis, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
    VALUES (${INSTANCE}::uuid, ${conversation}, ${teammateId}::uuid, ${projectId}::uuid, ${regionId}::uuid, ${unit}::uuid, ${unit}::uuid,
            'codex', ${unpriced ? 'mystery-model' : 'gpt-5'}, 'input', 1000, ${cost ?? '0'}, ${projectId === null ? null : 'person-tag'}, 'tier-1', 'estimated',
            ${`${day}T08:${String(seq % 60).padStart(2, '0')}:00.000Z`}::timestamptz, ${U(1000 + seq)}::uuid,
            ${unpriced ? JSON.stringify({ cost_availability: 'rate-unavailable' }) : null}::text::jsonb)`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  resetReportCache()
  const [r] = await t.db.insert(schema.region).values({ code: 'awp', displayName: 'AWP' }).returning()
  regionId = r!.id
  for (const [id, code] of [[UNIT_PRICED, 'priced'], [UNIT_PARTLY, 'partly'], [UNIT_NOTHING, 'nothing']] as const) {
    await t.db.insert(schema.orgUnit).values({ id, regionId, path: `awp_${code}`, code: `awp-${code}`, displayName: code, unitType: 'bu', isCostOwningUnit: true })
  }
  for (const [id, key, unit] of [[ADMIN, 'admin', UNIT_PRICED], [PRICED, 'priced', UNIT_PRICED], [PARTLY, 'partly', UNIT_PARTLY], [NOTHING, 'nothing', UNIT_NOTHING]] as const) {
    await t.db.insert(schema.teammate).values({ id, entraOid: `oid-awp-${key}`, email: `${key}@awp.test`, displayName: key, regionId, orgUnitId: unit, signedInAt: new Date('2026-01-05T00:00:00Z') })
  }
  await grantReportAccess(t.client, ADMIN)
  const [seed] = await t.client<{ id: string }[]>`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  const projects = [
    [P_PRICED, 'AWP-PRICED', UNIT_PRICED, 1000],
    [P_PARTLY, 'AWP-PARTLY', UNIT_PARTLY, 1000],
    [P_NOTHING, 'AWP-NOTHING', UNIT_NOTHING, 1000],
    [P_OVER, 'AWP-OVER', UNIT_PARTLY, 100],
    [P_END, 'AWP-END', UNIT_PRICED, 500],
  ] as const
  for (const [id, code, unit, budget] of projects) {
    await t.db.insert(schema.project).values({ id, code, codeHash: `h-${code.toLowerCase()}`, displayName: code, type: 'billable', regionId, costOwningUnitId: unit, createdAt: new Date('2026-01-05T00:00:00Z') })
    const end = id === P_END ? '2026-07-01T00:00:00Z' : null
    await t.client`INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${id}::uuid, NULL, ${budget}, tstzrange('2026-01-01T00:00:00Z'::timestamptz, ${end}::timestamptz), 'baseline', ${seed!.id}::uuid)`
  }
  for (const [projectId, who] of [[P_PARTLY, PARTLY], [P_NOTHING, NOTHING]] as const) {
    await t.db.insert(schema.projectAssignment).values({ projectId, teammateId: who, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
  }
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-awp-priced', teammateId: PRICED, projectCodeHash: 'h-awp-priced', rawProjectCode: 'AWP-PRICED',
    tool: 'claude-code', sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date('2026-03-01T00:00:00Z'), regionId, orgUnitId: UNIT_PRICED, costOwningUnitId: UNIT_PRICED,
  })

  await record(PRICED, P_PRICED, '2026-06-03', '40')
  await record(PARTLY, P_PARTLY, '2026-06-03', '40.006')
  await record(PARTLY, P_PARTLY, '2026-06-20', null)
  await record(NOTHING, P_NOTHING, '2026-06-20', null, 'conv-awp-nothing')
  await record(PARTLY, P_OVER, '2026-06-04', '120.009')
  await record(PARTLY, P_OVER, '2026-06-05', null)
  await record(PRICED, P_END, '2026-03-10', '300')
  await record(PRICED, P_END, '2026-04-10', null)
  await record(PRICED, P_END, '2026-05-10', '300')

  for (const project of [P_PRICED, P_PARTLY, P_NOTHING]) {
    for (const [day, usd] of [['2026-05-25', '10'], ['2026-06-01', '10'], ['2026-06-08', '10'], ['2026-06-15', '10'], ['2026-06-20', '100']] as const) {
      await t.client`INSERT INTO attribution_aggregate (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, total_tokens, total_cost_usd, record_count)
        VALUES ('project', ${project}::uuid, ${`${day}T00:00:00Z`}::timestamptz, ${`${day}T00:00:00Z`}::timestamptz + interval '1 day', 'day', 'codex', 'gpt-5', 'input', 1000, ${usd}, 1)`
    }
  }
  await buildUsageRollup(t.db)
}, 300_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

const clock = resolveServerClock(new Date(CLOCK))
const tx = () => t.db as never

function ev(params: Record<string, string>, query: string) {
  const url = `/x?${query}`
  const session = { teammateId: ADMIN, email: 'admin@awp.test', displayName: 'admin', role: 'platform-admin', regionId, orgPath: 'awp', issuedAt: CLOCK } as unknown as Session
  const e = {
    method: 'GET',
    path: url,
    context: { params, serverClock: clock },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450', origin: 'http://localhost:3450', cookie: '' } } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, session)
  return e as never
}
type Json = ReturnType<typeof JSON.parse>
const call = (h: unknown, params: Record<string, string>, query: string): Promise<Json> => (h as (e: never) => Promise<Json>)(ev(params, query))

describe('spending faster than usual', () => {
  it('compares no week that holds usage with no price', async () => {
    const v = await fetchProjectVelocities(tx(), [P_PRICED, P_PARTLY, P_NOTHING], () => 0.25, clock.settledThrough)
    expect(v.get(P_PRICED)).toMatchObject({ is_flagged: true, delta_pct: 9 })
    expect(v.get(P_PRICED)).not.toHaveProperty('current_unpriced')
    for (const id of [P_PARTLY, P_NOTHING]) expect(v.get(id)).toMatchObject({ is_flagged: false, delta_pct: null, current_unpriced: true })
  })

  it('tells nobody their week is up when it holds usage with no price', async () => {
    const now = new Date('2026-06-17T12:00:00Z')
    for (const who of [PRICED, PARTLY]) {
      for (const day of ['2026-05-19', '2026-05-26', '2026-06-02', '2026-06-09']) await record(who, null, day, '10')
      await record(who, null, '2026-06-16', '100')
    }
    await record(PARTLY, null, '2026-06-16', null)
    await runVelocityWatch(t.db, { now })
    const rows = await t.client<{ teammate_id: string }[]>`SELECT teammate_id::text AS teammate_id FROM alert_condition WHERE kind = 'velocity-warning'`
    expect(rows.map((r) => r.teammate_id)).toEqual([PRICED])
  })
})

describe('a Business Unit month with Codex usage that has no price', () => {
  it('has no forecast and no pass day, and rounds the spend down', async () => {
    const whole = await loadUnitUsageMonth(tx(), { unitId: UNIT_PRICED, clock })
    expect(whole.forecastUsd).not.toBeNull()
    expect(whole.m365Incomplete).toBeNull()
    for (const [unit, spent] of [[UNIT_PARTLY, 160.01], [UNIT_NOTHING, 0]] as const) {
      const m = await loadUnitUsageMonth(tx(), { unitId: unit, clock })
      expect(m).toMatchObject({ forecastUsd: null, passesBudgetOn: null, spentUsd: spent })
      expect(m.m365Incomplete).toBe('dollars incomplete: no price for some OpenAI Codex usage in 2026-06')
    }
  })

  it('gives its card no share, forecast or run-out date, and still says a budget already reached', async () => {
    const ccs = [UNIT_PRICED, UNIT_PARTLY, UNIT_NOTHING].map((id) => ({ id, code: id, displayName: id, regionId, regionCode: 'awp' }))
    const { cards } = await fetchCostCentreCards(tx(), ccs, calendarMonthWindow(new Date(CLOCK)), { month: '2026-06', now: new Date(CLOCK) }, { copilotChargeback: false, m365: false })
    const of = (id: string) => cards.find((c) => c.id === id)!
    expect(of(UNIT_PRICED).utilisation).not.toBeNull()
    expect(of(UNIT_PARTLY)).toMatchObject({ burnUsd: 160.01, utilisation: null, forecast: null, exhaustionDate: null, burnIncomplete: 'OpenAI Codex has no price for some usage' })
    expect(of(UNIT_PARTLY)).not.toHaveProperty('overBudget')
    expect(of(UNIT_NOTHING)).toMatchObject({ burnUsd: 0, utilisation: null, forecast: null })
    expect(summariseCostCentres(cards, null)).toMatchObject({ burnLowerBound: true, countNoAllocation: 0, countOnTrack: 1, countNotStarted: 0 })

    const csv = cardsToCsv(cards, { month: '2026-06', asOfDate: null })
    expect(csv).toContain('burn_state')
    expect(csv.split('\n').find((l) => l.startsWith('nothing') || l.startsWith(UNIT_NOTHING))).toMatch(/,unknown$/)

    const over = { ...of(UNIT_PARTLY), allocationUsd: 100 }
    await t.client`UPDATE allocation SET budget_usd = 10 WHERE scope_id = ${P_PARTLY}::uuid`
    await t.client`UPDATE allocation SET budget_usd = 10 WHERE scope_id = ${P_OVER}::uuid`
    const again = await fetchCostCentreCards(tx(), ccs, calendarMonthWindow(new Date(CLOCK)), { month: '2026-06', now: new Date(CLOCK) }, { copilotChargeback: false, m365: false })
    expect(again.cards.find((c) => c.id === over.id)).toMatchObject({ overBudget: true, utilisation: null })
    expect(summariseCostCentres(again.cards, null).countOverBudget).toBe(1)
    await t.client`UPDATE allocation SET budget_usd = 1000 WHERE scope_id = ${P_PARTLY}::uuid`
    await t.client`UPDATE allocation SET budget_usd = 100 WHERE scope_id = ${P_OVER}::uuid`
  })

  it('makes no forecast on the Business Unit report or the region report', async () => {
    resetReportCache()
    const whole = await call(drillHandler, { ccId: UNIT_PRICED }, 'month=2026-06')
    expect(whole.forecast).not.toBeNull()
    expect(whole).not.toHaveProperty('burnLowerBound')
    for (const unit of [UNIT_PARTLY, UNIT_NOTHING]) {
      const r = await call(drillHandler, { ccId: unit }, 'month=2026-06')
      expect(r).toMatchObject({ forecast: null, burnLowerBound: true })
    }
    const region = await call(regionHandler, {}, `month=2026-06&region=${regionId}`)
    expect(region.forecast).toBeNull()
    const all = await call(regionHandler, {}, 'month=2026-06')
    expect(all.forecast).toBeNull()
  })
})

describe('budget alerts', () => {
  it('records a floor as a floor, rounded down', async () => {
    await runBudgetAlert(t.db, { now: new Date(CLOCK) })
    const [over] = await t.client<{ facts: Json }[]>`SELECT facts FROM alert_condition WHERE kind = 'over-budget' AND project_id = ${P_OVER}::uuid`
    expect(over!.facts).toMatchObject({ atLeast: true, usedUsd: 120, overBy: 20, line: 'AWP-OVER was at least $20.00 over its June budget at an hourly check' })
    await t.client`UPDATE allocation SET budget_usd = 45 WHERE scope_id = ${P_PARTLY}::uuid`
    await runBudgetAlert(t.db, { now: new Date(CLOCK) })
    const [nearly] = await t.client<{ facts: Json }[]>`SELECT facts FROM alert_condition WHERE kind = 'budget-nearly-used' AND project_id = ${P_PARTLY}::uuid`
    expect(nearly!.facts).toMatchObject({ atLeast: true, usedUsd: 40, line: 'AWP-PARTLY has used at least 88% of its June budget' })
    // why(invariant): $40.006 against $40.00 is over, though the amount said is $40.00.
    await t.client`UPDATE allocation SET budget_usd = 40 WHERE scope_id = ${P_PARTLY}::uuid`
    await runBudgetAlert(t.db, { now: new Date(CLOCK) })
    const [cent] = await t.client<{ facts: Json }[]>`SELECT facts FROM alert_condition WHERE kind = 'over-budget' AND project_id = ${P_PARTLY}::uuid`
    expect(cent!.facts).toMatchObject({ atLeast: true, usedUsd: 40, overBy: 0, line: 'AWP-PARTLY was over its June budget at an hourly check' })
  })
})

describe('renewal advice', () => {
  it('gives no average when a month it would count holds usage with no price', async () => {
    const alert = await loadBudgetEndAlert(tx(), P_END, clock)
    expect(alert!.renewal!.recent).toBeNull()
  })
})

describe('moving a session whose usage has no price', () => {
  it('says it leaves its budget', async () => {
    await t.db.insert(schema.projectAssignment).values({ projectId: P_PRICED, teammateId: NOTHING, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
    const preview = await t.db.transaction((x) => previewSessionMove(x as never, NOTHING, 'conv-awp-nothing', P_PRICED))
    expect(preview.moves_off_budget).toBe(true)
    expect(preview.sources).toEqual([expect.objectContaining({ project_id: P_NOTHING, unpriced: true })])
  })
})

describe('the region report’s spending-fast list', () => {
  it('leaves out a person whose weeks hold usage with no price', async () => {
    for (const who of [PRICED, PARTLY]) await record(who, null, '2026-06-23', '5000')
    await rebuildUsageRollup(t.db)
    const rows = await fetchRegionalExceptions(tx(), { usageScope: () => sql`TRUE` } as never, 0.25, new Date(CLOCK))
    expect(rows.map((r) => r.teammateId)).toEqual([PRICED])
  })
})
