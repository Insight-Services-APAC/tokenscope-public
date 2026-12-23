// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import * as schema from '../../../drizzle/schema'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { buildUsageRollup } from '../helpers/usage-rollup'
import type { Session } from '../../../server/utils/auth'
import homeHandler from '../../../server/api/v1/me/home.get'
import usageHandler from '../../../server/api/v1/me/usage.get'
import toolHandler from '../../../server/api/v1/me/usage/tool.get'
import { spendByTool, spendByToolOverTwo } from '../../../server/usage/spend'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { ToolDetail } from '../../../shared/usage/by-tool'
import { AI_TOOL_CLASSES, type AiToolClass } from '../../../shared/usage/me-ai-budget'

let t: TestDb
const REGION = '9a1e0000-0000-4000-8000-000000000101'
const UNIT = '9a1e0000-0000-4000-8000-000000000102'
const ME = '9a1e0000-0000-4000-8000-000000000103'
const OTHER = '9a1e0000-0000-4000-8000-000000000104'
const PROJECT = '9a1e0000-0000-4000-8000-000000000105'

const TODAY = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
const d = (n: number): string => new Date(TODAY.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

type Body = Awaited<ReturnType<typeof usageHandler>>
const sess = (teammateId: string) => ({
  teammateId, email: 'bt@x.test', displayName: 'Bt', role: 'developer', regionId: REGION, orgPath: 'bt.svc', issuedAt: new Date().toISOString(),
}) as unknown as Session
const get = (who = ME) =>
  usageHandler(routeEvent({ method: 'GET', session: sess(who), query: { window: '30', from: d(29), to: d(0) } })) as Promise<Body>
const open = (tool: AiToolClass, who = ME, extra: Record<string, string> = {}) =>
  toolHandler(routeEvent({ method: 'GET', session: sess(who), query: { tool, from: d(29), to: d(0), ...extra } })) as Promise<ToolDetail>
const openAll = async (who = ME) => Object.fromEntries(await Promise.all(AI_TOOL_CLASSES.map(async (t) => [t, await open(t, who)] as const))) as Record<AiToolClass, ToolDetail>

async function spend(who: string, ago: number, tool: string, model: string, cost: string, extra: { tokens?: bigint; metadata?: unknown } = {}) {
  const instanceId = who === ME ? '9a1e0000-0000-4000-8000-0000000001aa' : '9a1e0000-0000-4000-8000-0000000001bb'
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: `conv-${tool}-${ago}`, teammateId: who, projectId: PROJECT, regionId: REGION, orgUnitId: UNIT,
    costOwningUnitId: UNIT, tool, model, tokenType: 'output', tokens: extra.tokens ?? 100n, costUsd: cost, activity: 'Build',
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${d(ago)}T00:00:01.000Z`), sourceRunId: randomUUID(),
    sourceSystem: 'log-analytics', metadata: extra.metadata as never,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget,m365-copilot'
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'bt', 'Bt')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type) VALUES (${UNIT}::uuid, ${REGION}::uuid, 'bt.svc', 'bt-svc', 'Bt unit', 'bu')`
  await c`INSERT INTO teammate (id, entra_oid, email, role, region_id, org_unit_id, signed_in_at)
          VALUES (${ME}::uuid, 'oid-bt-me', 'me@bt.test', 'developer', ${REGION}::uuid, ${UNIT}::uuid, now()),
                 (${OTHER}::uuid, 'oid-bt-other', 'other@bt.test', 'developer', ${REGION}::uuid, ${UNIT}::uuid, now())`
  await c`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
          VALUES (${PROJECT}::uuid, 'BT-P', 'h-bt-p', 'Bt project', 'billable', ${REGION}::uuid, ${UNIT}::uuid)`
  for (const [who, oid, instance] of [[ME, 'oid-bt-me', '9a1e0000-0000-4000-8000-0000000001aa'], [OTHER, 'oid-bt-other', '9a1e0000-0000-4000-8000-0000000001bb']] as const) {
    await t.db.insert(schema.instanceAttestation).values({
      instanceId: instance, principalOid: oid, teammateId: who, projectCodeHash: 'h-bt-p', rawProjectCode: 'BT-P', tool: 'claude-code',
      sessionTokenHash: `tok-${instance}`, tsStart: new Date(`${d(40)}T00:00:00Z`), regionId: REGION, orgUnitId: UNIT, costOwningUnitId: UNIT,
    })
  }
  await spend(ME, 20, 'claude-code', 'claude-opus-5', '1.005')
  await spend(ME, 20, 'claude-code', 'claude-sonnet-5', '1.005')
  await spend(ME, 0, 'claude-code', 'claude-opus-5', '0.335')
  await spend(ME, 15, 'copilot-cli', 'gpt-6.1-terra', '2.335')
  await spend(ME, 0, 'copilot-cli', 'gpt-6.1-terra', '0.005')
  await spend(ME, 14, 'codex', 'gpt-6.1-codex', '3.005')
  await spend(ME, 0, 'codex', 'mystery-model', '0', { tokens: 900n, metadata: { cost_availability: 'rate-unavailable' } })
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-000000000106', 'Fixture')`
  await c`INSERT INTO m365_read_status (read, permission, checked_at, last_good_at) VALUES ('people', 'granted', now(), now())`
  await c`INSERT INTO m365_user_day (day, state) VALUES (${d(10)}::date, 'complete')`
  await c`INSERT INTO m365_person_day (teammate_id, day, credits) VALUES (${ME}::uuid, ${d(10)}::date, 1300)`
  await spend(OTHER, 12, 'claude-code', 'claude-opus-5', '7.77')
}, 300_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  if (t) await stopTestDb(t)
}, 30_000)

const cents = (s: string): number => Math.round(Number(s) * 100)
const sum = (xs: Array<{ usd: string }>): number => xs.reduce((a, x) => a + cents(x.usd), 0)

function expectFoots(body: Body) {
  const by = body.by_tool
  expect(cents(by.total_usd)).toBe(cents(body.where_it_went.total_usd))
  // why(invariant): with a tool that has usage without a price the total is a floor, and so is every tool under it, each rounded down.
  const floor = by.tools.some((r) => r.at_least_usd !== undefined)
  if (!floor) return expect(sum(by.tools)).toBe(cents(by.total_usd))
  expect(sum(by.tools)).toBeLessThanOrEqual(cents(by.total_usd))
  expect(cents(by.total_usd) - sum(by.tools)).toBeLessThanOrEqual(by.tools.length)
}

function expectOpens(body: Body, details: Record<AiToolClass, ToolDetail>) {
  for (const row of body.by_tool.tools) {
    const tool = details[row.tool]
    expect(tool, row.tool).toMatchObject(row)
    expect(sum(tool.models), `${tool.tool} models`).toBe(cents(row.usd))
    expect(sum(tool.days), `${tool.tool} days`).toBe(cents(row.usd))
    expect(row.active_days).toBe(tool.days.length)
    expect(tool.days.map((x) => x.day)).toEqual([...tool.days.map((x) => x.day)].sort().reverse())
  }
}

const byName = (body: Body) => Object.fromEntries(body.by_tool.tools.map((x) => [x.tool, x]))

describe('GET /me/usage by_tool', () => {
  let live: Body
  let rolled: Body
  let liveOpen: Record<AiToolClass, ToolDetail>
  let rolledOpen: Record<AiToolClass, ToolDetail>
  beforeAll(async () => {
    live = await get()
    liveOpen = await openAll()
    await buildUsageRollup(t.db)
    rolled = await get()
    rolledOpen = await openAll()
  }, 120_000)

  it('adds up to the headline, tool by tool, day by day and model by model, to the cent', () => {
    expectFoots(live)
    expectFoots(rolled)
    expectOpens(live, liveOpen)
    expectOpens(rolled, rolledOpen)
    expect(rolled.by_tool.total_usd).toBe('7.69')
  })

  it('is the same before and after the days settle into the rollup', async () => {
    const rows = await t.client`SELECT count(*)::int AS n FROM usage_rollup_daily WHERE teammate_id = ${ME}::uuid`
    expect(rows[0]!.n).toBeGreaterThan(0)
    expect(rolled.by_tool).toEqual(live.by_tool)
    expect(rolled.model_mix).toEqual(live.model_mix)
    expect(rolled.series).toEqual(live.series)
    expect(rolled.series_by_model).toEqual(live.series_by_model)
    expect(rolledOpen).toEqual(liveOpen)
  })

  it('has a row per tool, with its days, models and sessions only when it is opened, today marked partial', () => {
    expect(Object.keys(byName(rolled)).sort()).toEqual(['claude', 'codex', 'github-copilot', 'm365-copilot'])
    for (const row of rolled.by_tool.tools) for (const k of ['models', 'days', 'sessions']) expect(k in row, `${row.tool} ${k}`).toBe(false)
    const tools = rolledOpen
    expect(tools.claude!.days.map((x) => [x.day, x.sessions, x.projects])).toEqual([[d(0), 1, ['Bt project']], [d(20), 1, ['Bt project']]])
    expect(tools.other).toMatchObject({ usd: '0.00', sessions: null, models: [], days: [] })
    expect(tools.claude!.days.map((x) => [x.day, x.partial])).toEqual([[d(0), true], [d(20), undefined]])
    expect(tools.claude!.models.map((m) => m.key).sort()).toEqual(['claude-opus-5', 'claude-sonnet-5'])
    expect(tools.claude!.sessions).toBeGreaterThan(0)
    expect(tools['github-copilot']!.days).toHaveLength(2)
  })

  it('never reads usage with no price as a firm $0.00', () => {
    const tools = byName(rolled)
    expect(tools.codex!.at_least_usd).toBe('3.00')
    expect(rolledOpen.codex.days.find((x) => x.day === d(0))).toMatchObject({ usd: '0.00', at_least_usd: '0.00' })
    expect(tools.claude!.at_least_usd).toBeUndefined()
    expect(tools['m365-copilot']).toMatchObject({ usd: '0.00', at_least_usd: '0.00', credits: 1300, unpriced_credits: 1300, active_days: 1 })
  })

  it('is there with the AI budget preview on as well as off, and the same', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = true`
    try {
      const on = await get()
      expect(on.by_tool).toEqual(rolled.by_tool)
      expectFoots(on)
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = false`
    }
  })

  it("leaves Microsoft 365 out while it is switched off", async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    try {
      expect(byName(await get())['m365-copilot']).toBeUndefined()
    } finally {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    }
  })

  it("never shows one person another's usage, and serves a person with one tool", async () => {
    const theirs = await get(OTHER)
    expect(theirs.by_tool.tools.map((x) => [x.tool, x.usd])).toEqual([['claude', '7.77']])
    expectFoots(theirs)
    expectOpens(theirs, await openAll(OTHER))
    expect(JSON.stringify(rolled.by_tool)).not.toContain('7.77')
  })

  it('an opened tool reads the signed-in person only, whoever the request names', async () => {
    const named = await open('claude', ME, { teammateId: OTHER, teammate_id: OTHER, person: OTHER })
    expect(named).toEqual(rolledOpen.claude)
    expect(JSON.stringify(named)).not.toContain('7.77')
    expect((await open('claude', OTHER)).usd).toBe('7.77')
    expect((await open('github-copilot', OTHER)).days).toEqual([])
  })

  it('an opened tool needs a signed-in person and a tool it knows', async () => {
    await expect(toolHandler(routeEvent({ method: 'GET', query: { tool: 'claude' } }))).rejects.toMatchObject({ statusCode: 401 })
    await expect(open('claude-code' as AiToolClass)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('two windows cut from one read equal the same windows read apart', async () => {
    const clock = resolveServerClock(new Date())
    const q = (days: number, endIso = clock.now) => ({ scope: { teammateId: ME, gate: null }, window: { startIso: `${d(days)}T00:00:00.000Z`, endIso }, clock })
    const [a, b] = await spendByToolOverTwo(t.db as never, q(29), q(14))
    expect([a, b]).toEqual([await spendByTool(t.db as never, q(29)), await spendByTool(t.db as never, q(14))])
    expect(b.totalUsd).toBeLessThan(a.totalUsd)
    const ended = q(29, `${d(10)}T00:00:00.000Z`)
    expect((await spendByToolOverTwo(t.db as never, ended, q(14)))[0]).toEqual(await spendByTool(t.db as never, ended))
  })

  it('GET /me/home says whether Copilot coverage is complete', async () => {
    const home = await homeHandler(routeEvent({ method: 'GET', session: sess(ME), query: {} }))
    expect(home.coverage).toEqual({ applicable: false, denominator: null, connected: 0, nonConnected: 0, stale: false })
  })

  it('is read by the reader for one person only, in one window', async () => {
    const window = { startIso: `${d(29)}T00:00:00.000Z`, endIso: new Date().toISOString() }
    const read = await spendByTool(t.db as never, { scope: { teammateId: OTHER, gate: null }, window, clock: resolveServerClock(new Date()) })
    expect(read.rows.map((r) => [r.tool, r.usd])).toEqual([['claude', 7.77]])
    expect(read.days.map((x) => x.key)).toEqual([d(12)])
  })
})
