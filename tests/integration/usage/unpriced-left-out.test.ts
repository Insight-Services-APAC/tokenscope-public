// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { grantReportAccess } from '../helpers/report-access'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import * as schema from '../../../drizzle/schema'
import { resetReportCache } from '../../../server/reporting/report-cache'
import { projectTotalsBasis } from '../../../server/usage/complete-spend'
import usageHandler from '../../../server/api/v1/me/usage.get'
import pageHandler from '../../../server/api/v1/me/projects/[code]/index.get'
import summaryHandler from '../../../server/api/v1/me/projects/summary.get'
import reportHandler from '../../../server/api/v1/reports/project/[code].get'
import outlookHandler from '../../../server/api/v1/me/projects/[code]/outlook.get'

// why(invariant): one member's Codex usage on a project has no price; another member's project total must say it leaves that out, on My usage, the project page and the outlook.
const CLOCK = '2026-06-25T09:00:00Z'
const MONTH = 'month=2026-06'
const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const INSTANCE = U(900)
const A = U(1)
const B = U(2)
const ADMIN = U(3)
const P = U(11)
const Q = U(12)

let t: TestDb
let regionId = ''
let unitId = ''
let seq = 0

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

async function record(teammateId: string, projectId: string, day: string, tool: string, model: string, tokens: number, cost: string, meta: Record<string, unknown> | null) {
  await t.client`INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
       tokens, cost_usd, project_basis, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
    VALUES (${INSTANCE}::uuid, ${`conv-ulo-${++seq}`}, ${teammateId}::uuid, ${projectId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            ${tool}, ${model}, 'input', ${tokens}, ${cost}, 'person-tag', 'tier-1', 'estimated',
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
  for (const [id, key] of [[A, 'a'], [B, 'b'], [ADMIN, 'admin']] as const) {
    await t.db.insert(schema.teammate).values({ id, entraOid: `oid-ulo-${key}`, email: `${key}@ulo.test`, displayName: key, regionId, orgUnitId: unitId })
  }
  await grantReportAccess(t.client, ADMIN)
  const [seed] = await t.client<{ id: string }[]>`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  for (const [id, code] of [[P, 'ULO-1'], [Q, 'ULO-2']] as const) {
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
}, 300_000)

afterAll(async () => {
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
  })
})
