// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { grantReportAccess } from '../helpers/report-access'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import * as schema from '../../../drizzle/schema'
import { resetReportCache } from '../../../server/reporting/report-cache'
import pageHandler from '../../../server/api/v1/me/projects/[code]/index.get'
import meToolModelsHandler from '../../../server/api/v1/me/projects/[code]/tool-models.get'
import reportToolModelsHandler from '../../../server/api/v1/reports/project/[code]/tool-models.get'
import outlookHandler from '../../../server/api/v1/me/projects/[code]/outlook.get'
import closeOutHandler from '../../../server/api/v1/me/projects/[code]/close-out/index.get'
import meLinesHandler from '../../../server/api/v1/me/projects/[code]/spend-lines.get'
import reportHandler from '../../../server/api/v1/reports/project/[code].get'
import reportLinesHandler from '../../../server/api/v1/reports/project/[code]/spend-lines.get'
import { fetchBudgetSpendLines } from '../../../server/usage/budget-spend-lines'

// why(invariant): with SPEND_SNAPSHOT_OUT set the test writes every route's JSON to that file, the before/after diff of a migration; otherwise it asserts the page's own figures.
const CLOCK = '2026-06-25T09:00:00Z'
const MONTH = 'month=2026-06'

let t: TestDb
let regionId = ''
let unitId = ''
const tm: Record<'a' | 'b' | 'c' | 'd' | 'admin', string> = { a: '', b: '', c: '', d: '', admin: '' }
const proj: Record<'p1' | 'p2', string> = { p1: '', p2: '' }
const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const INSTANCE = U(900)
let seq = 0
const snapshot: Record<string, unknown> = {}

const sessionOf = (teammateId: string, role: 'developer' | 'platform-admin' = 'developer'): Session =>
  ({ teammateId, email: `${teammateId}@snp.test`, displayName: 'Snp', role, regionId, orgPath: 'snp', issuedAt: new Date().toISOString() }) as unknown as Session

function ev(session: Session, code: string, query = MONTH) {
  const url = `/x?${query}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code }, serverClock: resolveServerClock(new Date(CLOCK)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450', origin: 'http://localhost:3450', cookie: '' } } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, session)
  return e as never
}
const call = <T>(h: unknown, session: Session, code: string, query?: string) => (h as (e: never) => Promise<T>)(ev(session, code, query))

const PEOPLE: Record<string, string> = { a: U(1), b: U(2), c: U(3), d: U(4), admin: U(5) }
async function person(key: string): Promise<string> {
  const [r] = await t.db.insert(schema.teammate).values({ id: PEOPLE[key]!, entraOid: `oid-snp-${key}`, email: `${key}@snp.test`, displayName: key, regionId, orgUnitId: unitId }).returning()
  return r!.id
}
async function project(code: string): Promise<string> {
  const [p] = await t.db.insert(schema.project).values({ id: U(code === 'SNP-1' ? 11 : 12), code, codeHash: `h-${code.toLowerCase()}`, displayName: code, type: 'billable', regionId, costOwningUnitId: unitId }).returning()
  return p!.id
}
async function fill(
  teammateId: string, day: string, tool: string, surface: string, cost: string,
  o: { projectId?: string; basis?: string | null; activity?: string; reason?: string; children?: Array<[string, string]> } = {},
) {
  const [row] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId, regionId, orgUnitId: unitId, day, tool, surface, costUsd: cost, tokens: 0n,
    projectId: o.projectId ?? null, projectBasis: o.projectId ? (o.basis === undefined ? 'person-tag' : o.basis) : null,
    activity: o.activity ?? null, modelGapReason: o.reason ?? null,
  }).returning()
  for (const [model, c] of o.children ?? []) {
    await t.db.insert(schema.unaccountedUsageModel).values({ unaccountedUsageId: row!.id, model, costUsd: c, tokens: 100n })
  }
}
async function otel(teammateId: string, projectId: string, day: string, model: string, cost: string, activity: string | null) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE, claudeSessionId: `conv-snp-${++seq}`, teammateId, projectId, regionId, orgUnitId: unitId,
    costOwningUnitId: unitId, tool: 'claude-code', model, tokenType: 'output', tokens: 1000n, costUsd: cost, activity,
    projectBasis: 'person-tag', fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${day}T12:00:00.000Z`), sourceRunId: U(1000 + seq),
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  resetReportCache()
  const [r] = await t.db.insert(schema.region).values({ code: 'snp', displayName: 'SNP' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'snp', code: 'snp-bu', displayName: 'SNP', unitType: 'bu', isCostOwningUnit: true }).returning()
  unitId = ou!.id
  for (const k of ['a', 'b', 'c', 'd', 'admin'] as const) tm[k] = await person(k)
  await grantReportAccess(t.client, tm.admin)
  proj.p1 = await project('SNP-1')
  proj.p2 = await project('SNP-2')
  for (const who of [tm.a, tm.b]) {
    await t.db.insert(schema.projectAssignment).values({ projectId: proj.p1, teammateId: who, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
  }
  await t.db.insert(schema.projectAssignment).values({ projectId: proj.p2, teammateId: tm.c, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-snp-a', teammateId: tm.a, projectCodeHash: 'h-snp-1', rawProjectCode: 'SNP-1',
    tool: 'claude-code', sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date('2026-05-01T00:00:00Z'), regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })

  await otel(tm.a, proj.p1, '2026-06-03', 'claude-opus-5-5', '30', 'feature-dev')
  await otel(tm.a, proj.p1, '2026-06-04', 'claude-sonnet-5-5', '10', null)
  await otel(tm.b, proj.p1, '2026-06-05', 'claude-opus-5.5', '6', 'debugging')

  await fill(tm.a, '2026-06-10', 'copilot-cli', 'interactive', '20', { projectId: proj.p1, activity: 'feature-dev', children: [['GPT-6.1 Terra', '12'], ['gpt-6.1-terra', '8']] })
  await fill(tm.a, '2026-06-10', 'copilot-cli', 'code-review', '7', { projectId: proj.p1, children: [['Code Review model', '7']] })
  await fill(tm.a, '2026-06-11', 'copilot-cli', 'code-review', '10', { projectId: proj.p1, basis: 'default-project', children: [['Code Review model', '10']] })
  await fill(tm.a, '2026-06-11', 'copilot-cli', 'interactive', '5', { projectId: proj.p1, basis: 'default-project', reason: 'provider-day-grain' })
  await fill(tm.a, '2026-06-12', 'copilot-cli', 'interactive', '6', { projectId: proj.p1, reason: 'provider-revision-drift' })
  await fill(tm.b, '2026-06-15', 'copilot-agent', 'coding-agent', '4', { projectId: proj.p1, children: [['Claude Opus 5.5', '4']] })
  await fill(tm.b, '2026-06-15', 'copilot-cli', 'code-review', '3', { projectId: proj.p1, activity: 'debugging', children: [['Code Review model', '3']] })
  await fill(tm.b, '2026-06-15', 'copilot-cli', 'interactive', '9', { projectId: proj.p1, children: [['gpt-6.1-sol', '9']] })

  await t.client`INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
    VALUES (${tm.d}::uuid, '*', daterange('2026-06-01', '2026-07-01'), 'own-default', gen_random_uuid(),
            ${JSON.stringify([{ p: proj.p1, pct: 100, b: 'own-default' }])}::jsonb)`
  await fill(tm.d, '2026-06-16', 'copilot-cli', 'code-review', '9', { children: [['Code Review model', '9']] })
  await fill(tm.d, '2026-06-16', 'copilot-cli', 'interactive', '3', { children: [['GPT-6.1 Terra', '3']] })

  await fill(tm.c, '2026-06-10', 'copilot-cli', 'interactive', '12', { projectId: proj.p2 })
  await fill(tm.c, '2026-06-10', 'copilot-cli', 'code-review', '3', { projectId: proj.p2 })
  await t.client`INSERT INTO reconciliation_record (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
      actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status, raw, surfaces)
    VALUES (${tm.c}::uuid, 'github', 'ent-snp', '2026-06-10'::date, 'copilot_interactive', 'teammate', ${regionId}::uuid, ${unitId}::uuid,
      1200, 'ai-credits', 12, 0, 0, 'indicative', 'untagged', 'proposed',
      ${JSON.stringify({ record: { used_cli: true, used_copilot_code_review_active: true } })}::jsonb, ARRAY['interactive', 'code-review'])`
  await buildUsageRollup(t.db)
}, 300_000)

afterAll(async () => {
  if (process.env.SPEND_SNAPSHOT_OUT) writeFileSync(process.env.SPEND_SNAPSHOT_OUT, JSON.stringify(snapshot, null, 2))
  if (t) await stopTestDb(t)
}, 30_000)

type Json = ReturnType<typeof JSON.parse>

const scrub = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x) => (k === 'aggregate_minutes_ago' ? null : x)))
const take = async <T>(key: string, p: Promise<T>): Promise<T> => {
  const out = await p
  snapshot[key] = scrub(out)
  return out
}

describe('the project page, one seeded month', () => {
  it('the page: its total and Copilot surfaces', async () => {
    const page = await take<Json>('page:p1', call(pageHandler, sessionOf(tm.a), 'SNP-1'))
    expect(Number(page.budget.window_cost_usd)).toBeGreaterThan(0)
    expect(page.budget.window_cost_usd).toBe('122.00')
    expect(page.copilot_surfaces.map((l) => [l.surface, l.cost_usd])).toEqual([['interactive', '43.00'], ['code-review', '29.00'], ['coding-agent', '4.00']])
    const p2 = await take<Json>('page:p2', call(pageHandler, sessionOf(tm.c), 'SNP-2'))
    expect(p2.copilot_surfaces).toBeNull()
  })
  it('the outlook and the close-out', async () => {
    const o = await take<Json>('outlook:p1', call(outlookHandler, sessionOf(tm.a), 'SNP-1'))
    const cli = o.by_tool.find((x) => x.tool === 'copilot-cli')
    expect(cli.bases.map((b) => [b.basis, b.label, b.cost_usd])).toEqual([
      ['tagged', 'tagged by session', '45.00'], ['default', 'own default project', '27.00'],
    ])
    expect(cli.total_usd).toBe('72.00')
    expect(Object.fromEntries(o.by_kind.map((k) => [k.label, k.cost_usd]))).toEqual({
      'Feature-dev': '50.00', Review: '26.00', Debugging: '9.00', 'Kind of work not given': '37.00',
    })
    const p2 = await call<Json>(outlookHandler, sessionOf(tm.c), 'SNP-2')
    expect(p2.by_kind.map((k) => [k.activity, k.cost_usd])).toEqual([[null, '15.00']])
    await take('outlook:p1:may', call(outlookHandler, sessionOf(tm.a), 'SNP-1', 'month=2026-05'))
  })
  it('the models behind each tool, over the same days as the outlook', async () => {
    const o = await call<Json>(outlookHandler, sessionOf(tm.a), 'SNP-1')
    const m = await take<Json>('tool-models:p1', call(meToolModelsHandler, sessionOf(tm.a), 'SNP-1'))
    expect([m.from, m.to]).toEqual([o.frame.from, o.frame.today])
    const usd = (tool: string) => Object.fromEntries(m.tools.find((t) => t.tool === tool).models.map((x) => [x.key, x.usd]))
    expect(usd('claude')).toEqual({ 'claude-opus-5-5': '36.00', 'claude-sonnet-5-5': '10.00' })
    expect(usd('github-copilot')).toEqual({
      'copilot-code-review': '29.00', 'gpt-6.1-terra': '23.00', 'gpt-6.1-sol': '9.00', 'claude-opus-5-5': '4.00',
      '__null_model:provider-revision-drift': '6.00', '__null_model:provider-day-grain': '5.00',
    })
    expect(m.tools.flatMap((t) => t.models).reduce((a: number, x) => a + Math.round(Number(x.usd) * 100), 0)).toBe(Math.round(Number(o.used_usd) * 100))
    const models = m.tools.flatMap((t) => t.models)
    expect(models.find((x) => x.key === 'copilot-code-review').label).toBe('Copilot code review')
    expect(models.some((x) => /Code Review model|GPT-6\.1 Terra|Claude Opus 5\.5/.test(x.label))).toBe(false)
    expect(models.find((x) => x.key === '__null_model:provider-day-grain').gap_reason).toBe('provider-day-grain')
    expect(await call(reportToolModelsHandler, sessionOf(tm.admin, 'platform-admin'), 'SNP-1')).toEqual(m)
    expect(await call<Json>(meToolModelsHandler, sessionOf(tm.a), 'SNP-1', 'month=2026-05')).toMatchObject({ from: '2026-05-01', to: '2026-05-31' })
    await expect(call(meToolModelsHandler, sessionOf(tm.d), 'SNP-1')).rejects.toMatchObject({ statusCode: 404 })
    await expect(call(reportToolModelsHandler, sessionOf(tm.a), 'SNP-1')).rejects.toMatchObject({ statusCode: expect.any(Number) })
  })
  it('the close-out of an ended project', async () => {
    await t.client`UPDATE project SET end_date = '2026-06-24T00:00:00Z'::timestamptz WHERE id = ${proj.p1}::uuid`
    const c = await take<Json>('closeout:p1', call(closeOutHandler, sessionOf(tm.a), 'SNP-1'))
    expect(c.spend.total_usd).toBe('122.00')
    expect(c.by_kind.find((k) => k.label === 'Review').cost_usd).toBe('26.00')
    expect(c.by_model.find((m) => m.key === 'copilot-code-review').label).toBe('Copilot code review')
  })
  it('the report and the spend lines', async () => {
    const rep = await take<Json>('report:p1', call(reportHandler, sessionOf(tm.admin, 'platform-admin'), 'SNP-1'))
    expect(rep.budget.window_cost_usd).toBe('122.00')
    const rl = await take<Json>('report-lines:p1', call(reportLinesHandler, sessionOf(tm.admin, 'platform-admin'), 'SNP-1'))
    expect(rl.lines.reduce((a: number, l) => a + Math.round(Number(l.cost_usd) * 100), 0)).toBe(12200)
    expect(rl.lines.filter((l) => l.day === '2026-06-10' && l.tool === 'copilot-cli' && l.teammate_id === tm.a).map((l) => l.surface).sort()).toEqual(['code-review', 'interactive'])
    await take('me-lines:p1:a', call(meLinesHandler, sessionOf(tm.a), 'SNP-1'))
    await take('me-lines:p1:b', call(meLinesHandler, sessionOf(tm.b), 'SNP-1'))
    const direct = await t.db.transaction(async (tx) =>
      fetchBudgetSpendLines(tx as never, proj.p1, { window: { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }, viewerId: tm.admin, selfOnly: false, peopleGrant: true, inScope: sql`TRUE` }, 5),
    )
    snapshot['lines:direct:limit5'] = scrub(direct)
  })
})
