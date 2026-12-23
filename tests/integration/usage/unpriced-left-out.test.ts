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
import { projectTotalsBasis } from '../../../server/usage/complete-spend'
import { teammateWindowDaily } from '../../../server/usage/me-usage-window'
import { getMyUsage } from '../../../server/utils/me-queries'
import { loadUntaggedWorklist } from '../../../server/usage/untagged-worklist'
import usageHandler from '../../../server/api/v1/me/usage.get'
import pageHandler from '../../../server/api/v1/me/projects/[code]/index.get'
import summaryHandler from '../../../server/api/v1/me/projects/summary.get'
import reportHandler from '../../../server/api/v1/reports/project/[code].get'
import homeHandler from '../../../server/api/v1/me/home.get'
import outlookHandler from '../../../server/api/v1/me/projects/[code]/outlook.get'

// why(invariant): one member's Codex usage on a project has no price; another member's project total must say it leaves that out, on My usage, the project page and the outlook.
const CLOCK = '2026-06-25T09:00:00Z'
const MONTH = 'month=2026-06'
const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const INSTANCE = U(900)
const A = U(1)
const B = U(2)
const ADMIN = U(3)
const C = U(4)
const D = U(5)
const E = U(6)
const F = U(7)
const P = U(11)
const Q = U(12)
const R = U(13)
const S = U(14)

let t: TestDb
let regionId = ''
let unitId = ''
let seq = 0
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const sessionOf = (teammateId: string, role: 'developer' | 'platform-admin' = 'developer'): Session =>
  ({ teammateId, email: `${teammateId}@ulo.test`, displayName: 'Ulo', role, regionId, orgPath: 'ulo', issuedAt: CLOCK }) as unknown as Session

function ev(session: Session, code: string | null, query = MONTH) {
  const url = `/x?${query}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: code ? { code } : {}, serverClock: resolveServerClock(new Date(CLOCK)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450', origin: 'http://localhost:3450', cookie: '' } } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, session)
  return e as never
}
type Json = ReturnType<typeof JSON.parse>
const call = (h: unknown, code: string | null, session = sessionOf(A), query?: string): Promise<Json> => (h as (e: never) => Promise<Json>)(ev(session, code, query))

async function record(teammateId: string, projectId: string | null, day: string, tool: string, model: string, tokens: number, cost: string, meta: Record<string, unknown> | null) {
  await t.client`INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
       tokens, cost_usd, project_basis, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
    VALUES (${INSTANCE}::uuid, ${`conv-ulo-${++seq}`}, ${teammateId}::uuid, ${projectId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            ${tool}, ${model}, 'input', ${tokens}, ${cost}, ${projectId === null ? null : 'person-tag'}, 'tier-1', 'estimated',
            ${`${day}T12:0${seq % 10}:00.000Z`}::timestamptz, ${U(1000 + seq)}::uuid, ${meta === null ? null : JSON.stringify(meta)}::jsonb)`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  resetReportCache()
  const [r] = await t.db.insert(schema.region).values({ code: 'ulo', displayName: 'ULO' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'ulo', code: 'ulo-bu', displayName: 'ULO', unitType: 'bu', isCostOwningUnit: true }).returning()
  unitId = ou!.id
  for (const [id, key] of [[A, 'a'], [B, 'b'], [ADMIN, 'admin'], [C, 'c'], [D, 'd'], [E, 'e'], [F, 'f']] as const) {
    await t.db.insert(schema.teammate).values({ id, entraOid: `oid-ulo-${key}`, email: `${key}@ulo.test`, displayName: key, regionId, orgUnitId: unitId })
  }
  await grantReportAccess(t.client, ADMIN)
  const [seed] = await t.client<{ id: string }[]>`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  for (const [id, code] of [[P, 'ULO-1'], [Q, 'ULO-2'], [R, 'ULO-3'], [S, 'ULO-4']] as const) {
    await t.db.insert(schema.project).values({ id, code, codeHash: `h-${code.toLowerCase()}`, displayName: code, type: 'billable', regionId, costOwningUnitId: unitId, createdAt: new Date('2026-01-05T00:00:00Z') })
    await t.client`INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${id}::uuid, NULL, 100, tstzrange('2026-01-01T00:00:00Z'::timestamptz, NULL), 'baseline', ${seed!.id}::uuid)`
  }
  for (const [projectId, who] of [[P, A], [P, B], [Q, A]] as const) {
    await t.db.insert(schema.projectAssignment).values({ projectId, teammateId: who, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
  }
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-ulo-a', teammateId: A, projectCodeHash: 'h-ulo-1', rawProjectCode: 'ULO-1',
    tool: 'claude-code', sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date('2026-05-01T00:00:00Z'), regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })

  await record(A, P, '2026-06-03', 'claude-code', 'claude-opus-5-5', 1000, '30', null)
  await record(A, Q, '2026-06-03', 'claude-code', 'claude-opus-5-5', 1000, '10', null)
  await record(B, P, '2026-06-08', 'codex', 'gpt-5', 1000, '0.089', null)
  await record(B, P, '2026-06-08', 'codex', 'gpt-5', 0, '0', { cost_availability: 'rate-unavailable', openai_credit_micros: 25_000 })
  const noRate = { cost_availability: 'rate-unavailable' }
  await record(C, S, '2026-06-08', 'claude-code', 'claude-opus-5-5', 1000, '4', null)
  await record(C, R, '2026-06-08', 'codex', 'gpt-5', 1000, '2.5', null)
  await record(C, R, '2026-06-08', 'codex', 'mystery-model', 1000, '0', noRate)
  await record(C, null, '2026-06-09', 'codex', 'mystery-model', 1000, '0', noRate)
  await record(B, null, '2026-06-10', 'copilot-cli', 'gpt-5', 1000, '1', null)
  await record(D, null, '2026-06-09', 'claude-code', 'claude-opus-5-5', 1000, '7.006', null)
  await record(D, null, '2026-06-09', 'codex', 'mystery-model', 1000, '0', noRate)
}, 300_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  if (t) await stopTestDb(t)
}, 30_000)

async function expectLowerBoundEverywhere() {
  const usage = await call(usageHandler, null)
  const row = (id: string) => (usage.where_it_went.rows as Json[]).find((r) => r.project_id === id)
  expect(row(P)).toMatchObject({ mine_usd: '30.00', project_total_usd: '30.08', project_total_lower_bound: true })
  expect(row(Q)).toMatchObject({ project_total_usd: '10.00' })
  expect(row(Q)).not.toHaveProperty('project_total_lower_bound')

  const page = await call(pageHandler, 'ULO-1')
  expect(page.budget).toMatchObject({ window_cost_usd: '30.08', allocation_usd: '100.00', lower_bound: true })
  expect((await call(pageHandler, 'ULO-2')).budget).not.toHaveProperty('lower_bound')

  const cards = (await call(summaryHandler, null, sessionOf(A), '')).projects as Json[]
  expect(cards.find((c) => c.code === 'ULO-1')).toMatchObject({ mtd_cost_usd: '30.08', lower_bound: true, projected_exhaustion_date: null })
  expect(cards.find((c) => c.code === 'ULO-2')).not.toHaveProperty('lower_bound')

  resetReportCache()
  const report = await call(reportHandler, 'ULO-1', sessionOf(ADMIN, 'platform-admin'))
  expect(report.budget).toMatchObject({ window_cost_usd: '30.08', lower_bound: true })

  const outlook = await call(outlookHandler, 'ULO-1')
  expect(outlook).toMatchObject({ lower_bound: true, used_usd: '30.08', used_pct: 30, forecast_end_usd: null })
  expect(outlook.sentence).toContain('has used at least 30% of this month')
  const control = await call(outlookHandler, 'ULO-2')
  expect(control).not.toHaveProperty('lower_bound')
  expect(control.sentence).not.toContain('at least')
}

async function expectOwnFloors() {
  const [usage, home] = [await call(usageHandler, null, sessionOf(C)), await call(homeHandler, null, sessionOf(C))]
  const row = (id: string) => (usage.where_it_went.rows as Json[]).find((r) => r.project_id === id)
  expect(row(R)).toMatchObject({ mine_usd: '2.50', mine_at_least_usd: '2.50' })
  expect(row(S)).not.toHaveProperty('mine_at_least_usd')
  expect(usage.where_it_went).toMatchObject({ untagged_usd: '0.00', untagged_at_least_usd: '0.00' })
  for (const month of [usage.mix, home] as Json[]) {
    const bucket = (code: string) => (month.buckets as Json[]).find((b) => b.project_code === code)
    expect(bucket('ULO-3')).toMatchObject({ cost_usd: '2.50', at_least_usd: '2.50' })
    expect(bucket('ULO-4')).not.toHaveProperty('at_least_usd')
    expect(month.unallocated).toMatchObject({ total_cost_usd: '0.00', at_least_usd: '0.00' })
  }

  const [noProject, noProjectHome] = [await call(usageHandler, null, sessionOf(D)), await call(homeHandler, null, sessionOf(D))]
  expect(noProject.where_it_went).toMatchObject({ rows: [], untagged_usd: '7.00', untagged_at_least_usd: '7.00', no_project: { worklist_usd: '7.00' } })
  expect(noProject.month).toMatchObject({ quota_used_usd: '7.00' })
  expect(noProject.allowance_ask).toMatchObject({ open_usd: '7.00' })
  expect(noProjectHome).toMatchObject({ buckets: [], unallocated: { total_cost_usd: '7.00', untagged_cost_usd: '7.00', at_least_usd: '7.00' }, allowance_ask: { open_usd: '7.00' } })
  const june = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }
  expect(await teammateWindowDaily(t.db, D, june)).toMatchObject({ unpriced: true })
  expect(await teammateWindowDaily(t.db, A, june)).not.toHaveProperty('unpriced')
  const may = await call(usageHandler, null, sessionOf(D), 'month=2026-05')
  expect(may.where_it_went).not.toHaveProperty('untagged_at_least_usd')
  expect(may.mix.unallocated).toHaveProperty('at_least_usd', '7.00')

  const priced = await call(homeHandler, null, sessionOf(A))
  expect(priced.unallocated).not.toHaveProperty('at_least_usd')
  expect((priced.buckets as Json[]).some((b) => 'at_least_usd' in b)).toBe(false)
}

describe('a person’s own usage with no price marks only the row it is in', () => {
  it('on the live path, with and without a project', async () => {
    await expectOwnFloors()
  })
})

describe('the to-do list', () => {
  it('marks a session with no price, and only that one', async () => {
    const { sessions } = await loadUntaggedWorklist(t.db as never, D, CLOCK)
    expect(sessions).toHaveLength(2)
    const of = (tool: string) => sessions.find((s) => s.tool === tool)
    expect(of('codex')).toMatchObject({ cost_usd: '0.0000', price_incomplete: true })
    expect(of('claude-code')).toMatchObject({ cost_usd: '7.0060' })
    expect(of('claude-code')).not.toHaveProperty('price_incomplete')
  })
})

describe('Copilot usage of the person’s own', () => {
  it.each([['theirs from a tool this month', B, true], ['none, with Claude and Codex usage', D, false]])('%s, the same on Home and My usage', async (_n, who, expected) => {
    expect((await call(homeHandler, null, sessionOf(who))).own_copilot_usage).toBe(expected)
    expect((await call(usageHandler, null, sessionOf(who))).own_copilot_usage).toBe(expected)
  })
})

describe('a project total that leaves out another member’s unpriced Codex usage', () => {
  it('reads as a lower bound on the live path', async () => {
    await expectLowerBoundEverywhere()
  })

  it('still reads as a lower bound once the days are settled in the rollup', async () => {
    await buildUsageRollup(t.db)
    const [cell] = await t.client<{ unpriced: string; records: string }[]>`
      SELECT SUM(unpriced_tokens)::text AS unpriced, SUM(unpriced_records)::text AS records
        FROM usage_rollup_daily WHERE project_id = ${P}::uuid AND tool = 'codex'`
    expect(cell).toEqual({ unpriced: '0', records: '1' })
    const basis = await projectTotalsBasis(t.db as never, CLOCK, { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }, { pastHorizon: true })
    expect(basis, 'My usage must read the project totals from the rollup here').not.toBeNull()
    await expectLowerBoundEverywhere()
    await expectOwnFloors()
  })
})

// why(invariant): E has priced usage on S and on no project, and Microsoft 365 credits on R and on no project; F has only credits. No credit price is set.
describe('Microsoft 365 credits with no price mark only the figures that hold them', () => {
  const credits = (who: string, day: string, amount: number, projectId: string | null) =>
    t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits, project_id, project_basis, source, model_gap_reason)
      VALUES (${who}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${day}::date, 'm365-copilot', 0, 0, ${amount}, ${projectId}::uuid,
              ${projectId === null ? null : 'person-tag'}, 'api-reconciled', 'provider-day-grain')`
  const read = async (who: string) => ({ usage: await call(usageHandler, null, sessionOf(who)), home: await call(homeHandler, null, sessionOf(who)) })
  const bucketOf = (month: Json, code: string) => (month.buckets as Json[]).find((b) => b.project_code === code)
  const rowOf = (usage: Json, id: string) => (usage.where_it_went.rows as Json[]).find((r) => r.project_id === id)

  beforeAll(async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
    await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)
      ON CONFLICT (key) DO UPDATE SET m365_copilot = true`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES (${U(950)}, 'Fixture')`
    await record(E, S, '2026-06-08', 'claude-code', 'claude-opus-5-5', 1000, '4', null)
    await record(E, null, '2026-06-09', 'claude-code', 'claude-opus-5-5', 1000, '3', null)
    await credits(E, '2026-06-10', 1300, R)
    await credits(E, '2026-06-11', 0.5, null)
    await credits(F, '2026-06-11', 400, null)
  }, 60_000)

  async function expectAmountsUnchanged() {
    const { usage, home } = await read(E)
    expect(rowOf(usage, S)).toMatchObject({ mine_usd: '4.00' })
    expect(usage.where_it_went).toMatchObject({ total_usd: '7.00', untagged_usd: '3.00' })
    expect(home).toMatchObject({ total_cost_usd: '4.00', unallocated: { total_cost_usd: '3.00' } })
    return { usage, home }
  }

  async function expectMarked() {
    const { usage, home } = await expectAmountsUnchanged()
    expect(rowOf(usage, R)).toMatchObject({ mine_usd: '0.00', mine_at_least_usd: '0.00' })
    expect(rowOf(usage, S)).not.toHaveProperty('mine_at_least_usd')
    expect(usage.where_it_went).toMatchObject({ untagged_at_least_usd: '3.00' })
    const assistant = await getMyUsage(t.db as never, E, new Date(CLOCK))
    for (const month of [usage.mix, home, assistant] as Json[]) {
      expect(bucketOf(month, 'ULO-3')).toMatchObject({ cost_usd: '0.00', at_least_usd: '0.00' })
      expect(bucketOf(month, 'ULO-4')).not.toHaveProperty('at_least_usd')
      expect(month.unallocated).toMatchObject({ total_cost_usd: '3.00', at_least_usd: '3.00' })
    }
    const only = await read(F)
    expect(only.usage.where_it_went).toMatchObject({ rows: [], untagged_usd: '0.00', untagged_at_least_usd: '0.00' })
    expect(only.home).toMatchObject({ buckets: [], unallocated: { total_cost_usd: '0.00', at_least_usd: '0.00' } })
  }

  async function expectNoMark() {
    const { usage, home } = await expectAmountsUnchanged()
    const only = await read(F)
    for (const body of [usage, home, only.usage, only.home]) expect(JSON.stringify(body)).not.toContain('at_least_usd')
    return usage
  }

  async function expectSwitchAndPrice() {
    await expectMarked()
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    try {
      expect(rowOf(await expectNoMark(), R), 'nothing about Microsoft while it is off').toBeUndefined()
    } finally {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    }
    await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', '2026-06-01', 0.01)`
    try {
      await expectNoMark()
    } finally {
      await t.client`DELETE FROM m365_price`
    }
  }

  it('on the live path, never while the preview is off, and never once a price is set', async () => {
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
    await expectSwitchAndPrice()
  })

  it('the same once the days are settled in the rollup', async () => {
    await rebuildUsageRollup(t.db)
    const [cell] = await t.client<{ credits: string }[]>`
      SELECT SUM(credits)::text AS credits FROM usage_rollup_daily WHERE teammate_id = ${E}::uuid AND tool = 'm365-copilot'`
    expect(Number(cell!.credits)).toBe(1300.5)
    await expectSwitchAndPrice()
  })
})
