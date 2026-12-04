// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import summaryGet from '../../../server/api/v1/ai-budget/summary.get'
import toolsGet from '../../../server/api/v1/ai-budget/tools.get'
import unitsGet from '../../../server/api/v1/ai-budget/units.get'
import budgetsGet from '../../../server/api/v1/ai-budget/budgets.get'
import budgetsPut from '../../../server/api/v1/ai-budget/budgets.put'
import capabilitiesGet from '../../../server/api/v1/me/capabilities.get'
import { evaluateBudgetAlerts } from '../../../server/ai-budget/alert-facts'

const NOW = new Date('2026-11-20T10:00:00Z')
const COMBOS = [
  { name: 'off/off', budget: false, m365: false },
  { name: 'on/off', budget: true, m365: false },
  { name: 'off/on', budget: false, m365: true },
  { name: 'on/on', budget: true, m365: true },
] as const

let t: TestDb
let regionId = ''
let platformId = ''
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot,ai-budget'
  const [r] = await t.db.insert(schema.region).values({ code: 'sm-r', displayName: 'SM R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'sm.svc', code: 'sm-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  const [p] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-sm-platform', email: 'sm-platform@x.test', role: 'platform-admin', regionId, orgUnitId: o!.id, signedInAt: new Date() })
    .returning()
  platformId = p!.id
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

const platform = (): Session =>
  ({ teammateId: platformId, email: 'sm-platform@x.test', displayName: 'P', role: 'platform-admin', regionId, orgPath: 'sm.svc', issuedAt: NOW.toISOString() }) as Session

async function setSwitches(budget: boolean, m365: boolean) {
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget)
    VALUES ('policy', ${m365}, ${budget})
    ON CONFLICT (key) DO UPDATE SET m365_copilot = EXCLUDED.m365_copilot, ai_budget = EXCLUDED.ai_budget`
  // why(invariant): Microsoft figures show only while a tenant is connected, so the "on" rows need one.
  await t.client`DELETE FROM m365_tenant`
  if (m365) await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000b1', 'Fixture')`
}

function ev(method: 'GET' | 'PUT', extra: { query?: Record<string, string>; body?: unknown } = {}) {
  const e = routeEvent({ method, session: platform(), ...extra })
  e.context.serverClock = resolveServerClock(NOW)
  return e
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

describe.each(COMBOS)('ai-budget $name (budget=$budget, m365=$m365)', ({ budget, m365 }) => {
  it('the tab capability follows the ai-budget switch alone', async () => {
    await setSwitches(budget, m365)
    const caps = (await capabilitiesGet(routeEvent({ method: 'GET', session: platform() }))) as { features?: string[] }
    expect(caps.features?.includes('ai-budget') ?? false).toBe(budget)
    expect(caps.features?.includes('m365-copilot') ?? false).toBe(m365)
  })

  it('every AI budget route is 404 unless ai-budget is on', async () => {
    await setSwitches(budget, m365)
    const q = { year: '2026' }
    const codes = await Promise.all(
      [summaryGet, toolsGet, unitsGet, budgetsGet].map((h) => status(h(ev('GET', { query: q })) as Promise<unknown>)),
    )
    for (const c of codes) expect(c === 404).toBe(!budget)
  })

  it('Microsoft is in the tools, the units note and the summary only when both are on', async () => {
    await setSwitches(budget, m365)
    if (!budget) return
    const q = { year: '2026' }
    const tools = (await toolsGet(ev('GET', { query: q }))) as { panels: { tool: string }[] }
    expect(tools.panels.some((p) => p.tool === 'microsoft')).toBe(m365)
    const units = (await unitsGet(ev('GET', { query: q }))) as { microsoft_note: string | null }
    expect(units.microsoft_note !== null).toBe(m365)
    const summary = (await summaryGet(ev('GET', { query: q }))) as { tools: { tool: string }[] }
    expect(summary.tools.some((x) => x.tool === 'microsoft')).toBe(m365)
  })

  it('a Microsoft tool budget is accepted only when both are on', async () => {
    await setSwitches(budget, m365)
    const body = { level: 'tool', tool: 'microsoft', year: 2046, split: { mode: 'even', year_usd: '12' } }
    const code = await status(budgetsPut(ev('PUT', { body })) as Promise<unknown>)
    expect(code).toBe(budget && m365 ? 200 : 404)
  })

  it('budget alerts are evaluated only when ai-budget is on', async () => {
    await setSwitches(budget, m365)
    const r = await evaluateBudgetAlerts(t.db as never, NOW)
    if (budget) expect(r?.switchedOff).toBe(false)
    else expect(r === null || r.switchedOff).toBe(true)
  })
})

describe('ai-budget with the switch on and the tenant disconnected', () => {
  it('shows no Microsoft panel, tool, note or alert fact until the tenant is connected again', async () => {
    await setSwitches(true, true)
    const q = { year: '2026' }
    const on = (await toolsGet(ev('GET', { query: q }))) as { panels: { tool: string }[] }
    expect(on.panels.some((p) => p.tool === 'microsoft')).toBe(true)
    await t.client`UPDATE m365_tenant SET disconnected_at = now()`
    try {
      const tools = (await toolsGet(ev('GET', { query: q }))) as { panels: { tool: string }[] }
      expect(tools.panels.some((p) => p.tool === 'microsoft')).toBe(false)
      const units = (await unitsGet(ev('GET', { query: q }))) as { microsoft_note: string | null }
      expect(units.microsoft_note).toBeNull()
      const summary = (await summaryGet(ev('GET', { query: q }))) as { tools: { tool: string }[] }
      expect(summary.tools.some((x) => x.tool === 'microsoft')).toBe(false)
    } finally {
      await t.client`UPDATE m365_tenant SET disconnected_at = NULL`
    }
    const back = (await toolsGet(ev('GET', { query: q }))) as { panels: { tool: string }[] }
    expect(back.panels.some((p) => p.tool === 'microsoft')).toBe(true)
  })
})
