// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import * as schema from '../../../drizzle/schema'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import homeHandler from '../../../server/api/v1/me/home.get'
import recentHandler from '../../../server/api/v1/me/home/recent.get'
import usageHandler from '../../../server/api/v1/me/usage.get'
import toolHandler from '../../../server/api/v1/me/usage/tool.get'
import dayHandler from '../../../server/api/v1/me/usage/day.get'
import activityHandler from '../../../server/api/v1/me/activity/[activity].get'
import aiBudgetHandler from '../../../server/api/v1/me/ai-budget.get'
import type { ToolDetail } from '../../../shared/usage/by-tool'
import type { UsageDayResponse } from '../../../shared/schemas/usage-day'

let t: TestDb
const REGION = '9a1e0000-0000-4000-8000-000000000201'
const UNIT = '9a1e0000-0000-4000-8000-000000000202'
const PRICED = '9a1e0000-0000-4000-8000-000000000203'
const PARTLY = '9a1e0000-0000-4000-8000-000000000204'
const HARBOUR = '9a1e0000-0000-4000-8000-000000000205'
const ATLAS = '9a1e0000-0000-4000-8000-000000000206'
const DEVICE: Record<string, string> = { [PRICED]: '9a1e0000-0000-4000-8000-0000000002aa', [PARTLY]: '9a1e0000-0000-4000-8000-0000000002bb' }

const TODAY = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
const d = (n: number): string => new Date(TODAY.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const sess = (who: string) => ({
  teammateId: who, email: 'sum@x.test', displayName: 'Sum', role: 'developer', regionId: REGION, orgPath: 'sum.svc', issuedAt: new Date().toISOString(),
}) as unknown as Session
const call = <T>(handler: (e: never) => unknown, who: string, query: Record<string, string> = {}, params: Record<string, string> = {}) =>
  handler(routeEvent({ method: 'GET', session: sess(who), query, params }) as never) as Promise<T>

type Usage = Awaited<ReturnType<typeof usageHandler>>
type Home = Awaited<ReturnType<typeof homeHandler>>
type Recent = Awaited<ReturnType<typeof recentHandler>>
type Activity = Awaited<ReturnType<typeof activityHandler>>
type AiBudget = Awaited<ReturnType<typeof aiBudgetHandler>>
const range = { window: '30', from: d(29), to: d(0) }

async function spend(who: string, ago: number, conv: string, cost: string, over: Record<string, unknown> = {}) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: DEVICE[who]!, claudeSessionId: `${conv}-${who.slice(-1)}`, teammateId: who, projectId: null, regionId: REGION, orgUnitId: UNIT,
    tool: 'claude-code', model: 'claude-opus-5', tokenType: 'output', tokens: 100n, costUsd: cost, activity: null,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${d(ago)}T00:00:01.000Z`), sourceRunId: randomUUID(),
    sourceSystem: 'log-analytics', ...over,
  } as never)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget,m365-copilot'
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, true)`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'sum', 'Sum')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type) VALUES (${UNIT}::uuid, ${REGION}::uuid, 'sum.svc', 'sum-svc', 'Sum unit', 'bu')`
  for (const [id, code] of [[HARBOUR, 'SUM-HARBOUR'], [ATLAS, 'SUM-ATLAS']] as const) {
    await c`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
            VALUES (${id}::uuid, ${code}, ${`h-${code}`}, ${code}, 'billable', ${REGION}::uuid, ${UNIT}::uuid)`
  }
  for (const who of [PRICED, PARTLY]) {
    await c`INSERT INTO teammate (id, entra_oid, email, role, region_id, org_unit_id, signed_in_at)
            VALUES (${who}::uuid, ${`oid-${who}`}, ${`${who}@sum.test`}, 'developer', ${REGION}::uuid, ${UNIT}::uuid, now())`
    await t.db.insert(schema.instanceAttestation).values({
      instanceId: DEVICE[who]!, principalOid: `oid-${who}`, teammateId: who, projectCodeHash: 'h-SUM-HARBOUR', rawProjectCode: 'SUM-HARBOUR', tool: 'claude-code',
      sessionTokenHash: `tok-${who}`, tsStart: new Date(`${d(40)}T00:00:00Z`), regionId: REGION, orgUnitId: UNIT, costOwningUnitId: UNIT,
    })
    // why(invariant): every amount carries a part of a cent, so a sum of rounded parts misses its rounded total.
    await spend(who, 0, 'harbour', '10.006', { projectId: HARBOUR, costOwningUnitId: UNIT })
    await spend(who, 0, 'atlas', '10.006', { projectId: ATLAS, costOwningUnitId: UNIT, model: 'claude-sonnet-5' })
    await spend(who, 0, 'review', '5.004', { activity: 'review' })
    await spend(who, 0, 'plan', '3.004', { activity: 'plan' })
    await spend(who, 0, 'loose', '2.006')
    await spend(who, 0, 'copilot', '1.006', { tool: 'copilot-cli', model: 'gpt-6.1-terra' })
    await spend(who, 3, 'half', '1.005')
    for (const n of [1, 2, 3]) await spend(who, 4, `tiny-${n}`, '0.004')
    await spend(who, 5, 'beside', '2.004')
    await t.db.insert(schema.unaccountedUsage).values({ teammateId: who, regionId: REGION, orgUnitId: UNIT, day: d(5), tool: 'copilot-cli', costUsd: '4.504000' })

    for (const ago of [0, 3]) await spend(who, ago, 'disowned', '50.00', { activity: 'review', fidelityTier: 'tier-2' })
    await c`INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, reason)
      VALUES (${`disowned-${who.slice(-1)}`}, ${DEVICE[who]!}::uuid, ${who}::uuid, ${REGION}::uuid, ${UNIT}::uuid, now(), now(), now(), 'api-uncorroborated')`
    await c`INSERT INTO attribution_aggregate
        (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, total_tokens, total_cost_usd, advisory_cost_usd, record_count, refresh_at)
      VALUES ('teammate', ${who}::uuid, ${`${d(3)}T00:00:00Z`}::timestamptz, ${`${d(2)}T00:00:00Z`}::timestamptz, 'day', 'claude-code', 'claude-opus-5', 'output', 200, 51.005, 50, 2, now())`
  }
  await spend(PARTLY, 0, 'codex', '5.008', { tool: 'codex', model: 'gpt-6.1-codex', projectId: HARBOUR, costOwningUnitId: UNIT })
  await spend(PARTLY, 3, 'codex-old', '1.008', { tool: 'codex', model: 'gpt-6.1-codex' })
  await spend(PARTLY, 0, 'codex', '0', { tool: 'codex', model: 'mystery-model', tokens: 900n, metadata: { cost_availability: 'rate-unavailable' }, projectId: HARBOUR, costOwningUnitId: UNIT })
}, 300_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  if (t) await stopTestDb(t)
}, 30_000)

const cents = (s: string | number | null | undefined): number => Math.round(Number(s ?? 0) * 100)
const tileOf = (u: Usage) => u.hero_tiles.tiles.find((x) => x.key === 'attributed')!

describe.each([
  ['everything priced', PRICED, false],
  ['some of it without a price', PARTLY, true],
] as const)('Home and My usage: every total is the sum of what is shown under it, %s', (_n, who, floor) => {
  // why(invariant): a firm total equals its parts to the cent; an "at least" total is never less than its parts, and no more than a cent for each part above them.
  const addsUp = (what: string, parts: Array<string | number | null | undefined>, total: string | null | undefined) => {
    const sum = parts.reduce<number>((a, x) => a + cents(x), 0)
    if (!floor) return expect(sum, what).toBe(cents(total))
    expect(sum, what).toBeLessThanOrEqual(cents(total))
    expect(cents(total) - sum, `${what}: nothing is missing`).toBeLessThanOrEqual(parts.length)
  }

  it('the month: Home and My usage state one amount, and projects, tools and the usage on no project add up to it', async () => {
    const home = await call<Home>(homeHandler, who)
    const usage = await call<Usage>(usageHandler, who)
    const total = floor ? home.total_floor_usd : usage.where_it_went.total_usd
    expect(tileOf(usage)).toMatchObject({ floor_usd: home.total_floor_usd, value_usd: usage.where_it_went.total_usd })
    expect(usage.by_tool.total_usd).toBe(usage.where_it_went.total_usd)
    addsUp('Home total', [home.total_cost_usd, home.unallocated.total_cost_usd], total)
    addsUp('Home projects', home.buckets.map((b) => b.cost_usd), home.total_cost_usd)
    const byCode = Object.fromEntries(home.buckets.map((b) => [b.project_code, b.cost_usd]))
    for (const r of usage.where_it_went.rows) expect(r.mine_usd, `${r.code} on both pages`).toBe(byCode[r.code])
    expect(usage.where_it_went.untagged_usd).toBe(home.unallocated.total_cost_usd)
  })

  it.each([['the month', {}], ['the last 30 days', range]])('My usage, %s: rows, tools and their parts', async (_w, query: Record<string, string>) => {
    const usage = await call<Usage>(usageHandler, who, query)
    const total = floor ? tileOf(usage).floor_usd : tileOf(usage).value_usd
    const where = usage.where_it_went
    addsUp('projects and none', [...where.rows.map((r) => r.mine_usd), where.untagged_usd], total)
    const np = where.no_project
    addsUp('usage on no project', [np.worklist_usd, np.activity_tagged_usd, np.dismissed_usd, np.untaggable_usd, np.frozen_usd], where.untagged_usd)
    addsUp('activities', usage.mix.tagged_spend.map((a) => a.cost_usd), usage.mix.unallocated.tagged_cost_usd)
    addsUp('tools', usage.by_tool.tools.map((r) => r.usd), total)
    for (const row of usage.by_tool.tools) {
      const tool = await call<ToolDetail>(toolHandler, who, { tool: row.tool, ...query })
      expect(tool, row.tool).toMatchObject(row)
      addsUp(`${row.tool} models`, tool.models.map((m) => m.usd), row.usd)
      addsUp(`${row.tool} days`, tool.days.map((x) => x.usd), row.usd)
      if (tool.claude) addsUp('Claude surfaces', tool.claude.surfaces.map((s) => s.usd), row.usd)
    }
    expect(usage.fidelity.advisory_cost_usd, 'a disowned session is not indicative spend').toBe('0.00')
  })

  it('a day: its sessions, the rest of it, and the same amount on both charts', async () => {
    const usage = await call<Usage>(usageHandler, who, range)
    const recent = await call<Recent>(recentHandler, who, { window: '30' })
    expect(recent.series).toEqual(usage.series)
    if (!floor) addsUp('recent days', recent.series.map((x) => x.cost_usd), recent.total_cost_usd)
    for (const [ago, rest] of [[0, 0], [3, 0], [4, 0], [5, 4.5]] as const) {
      const day = await call<UsageDayResponse>(dayHandler, who, { day: d(ago) })
      expect(day.day_usd, `day ${ago}`).toBe(recent.series.find((x) => x.day === d(ago))!.cost_usd)
      const sessions = day.sessions.reduce((a, s) => a + cents(s.cost_usd), 0)
      if (day.day_incomplete) expect(sessions).toBeLessThanOrEqual(cents(day.total_usd))
      else expect(sessions).toBe(cents(day.total_usd))
      expect(cents(day.total_usd) + cents(day.rest_usd), `day ${ago} rest`).toBe(cents(day.day_usd))
      expect(Number(day.rest_usd)).toBeCloseTo(rest, 1)
      expect(JSON.stringify(day.sessions)).not.toContain('disowned')
    }
  })

  it('an activity opens on the sessions its amount counts, without the disowned one', async () => {
    const detail = await call<Activity>(activityHandler, who, { window: '30' }, { activity: 'review' })
    expect(detail).toMatchObject({ total_cost_usd: '5.00', session_count: 1 })
  })

  it('a project split by tool adds up to its row', async () => {
    const body = await call<AiBudget>(aiBudgetHandler, who, range)
    expect(body.where_it_went.length).toBeGreaterThanOrEqual(3)
    for (const row of body.where_it_went) {
      const sum = row.by_tool.reduce((a, x) => a + cents(x.usd), 0)
      if (row.by_tool.some((x) => x.unpriced)) expect(sum).toBeLessThanOrEqual(cents(row.total_usd))
      else expect(sum, row.code ?? 'none').toBe(cents(row.total_usd))
    }
  })
})
