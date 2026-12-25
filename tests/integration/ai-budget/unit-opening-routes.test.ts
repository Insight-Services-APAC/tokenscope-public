// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createCapturingDb, type CapturingDb } from '../volume/harness'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import type { H3Event } from 'h3'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as schema from '../../../drizzle/schema'
import { resolveServerClock } from '../../../shared/reports/clock'
import { calendarMonthWindow } from '../../../server/utils/period'
import { completeProjectSpend } from '../../../server/usage/complete-spend'
import { m365Aggregates, type M365AggregateRow } from '../../../server/usage/m365-lane'
import { fetchCostCentreAllocation, fetchCostCentreBurnDrill } from '../../../server/reporting/cost-centres'
import headGet from '../../../server/api/v1/ai-budget/unit-opening/[ccId].get'
import detailGet from '../../../server/api/v1/ai-budget/unit-opening/[ccId]/detail.get'
import projectPageGet from '../../../server/api/v1/me/projects/[code]/index.get'
import askPost from '../../../server/api/v1/ai-budget/unit-opening/[ccId]/ask-manager.post'
import remindPost from '../../../server/api/v1/ai-budget/unit-opening/[ccId]/remind.post'
import backingGet from '../../../server/api/v1/ai-budget/unit-backing.get'
import type { UnitBacking, UnitOpeningDetail, UnitOpeningHead } from '../../../shared/ai-budget/unit-opening'

const held = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../server/db/index', async (orig) => {
  const real = await orig<typeof import('../../../server/db/index')>()
  return { ...real, getDb: () => (held.db ?? real.getDb()) as ReturnType<typeof real.getDb> }
})

const NOW = new Date('2026-11-20T10:00:00Z')
type Who = 'platform' | 'adminR1' | 'adminR2' | 'ownerA' | 'finance' | 'finOps' | 'mgr' | 'pA1' | 'pA2' | 'pB' | 'dev' | 'pD'

let t: TestDb
let cap: CapturingDb
const who = {} as Record<Who, string>
const region = { r1: '', r2: '' }
const unit = { A: '', B: '', C: '', D: '' }
const proj = { over: '', nobudget: '', other: '', d: '' }
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

// why(invariant): a tagged row carries its project's home unit as cost_owning_unit_id, the way the ingest path stamps it; an untagged row has none, so it is in no unit's burn.
async function rollup(p: Who, d: string, usd: number, project: string | null, provenance = 'otel') {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
    SELECT ${d}::date, tm.id, tm.region_id, tm.org_unit_id, (SELECT pr.cost_owning_unit_id FROM project pr WHERE pr.id = ${project}::uuid), ${project}::uuid, 'claude-code', ${provenance}, 'own-tag', ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${who[p]}::uuid`
}

async function rollupAssigned(p: Who, d: string, usd: number, project: string) {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
    SELECT ${d}::date, tm.id, tm.region_id, tm.org_unit_id, (SELECT pr.cost_owning_unit_id FROM project pr WHERE pr.id = ${project}::uuid), ${project}::uuid, 'claude-code', 'otel', 'assigned', ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${who[p]}::uuid`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  cap = createCapturingDb(t.url)
  held.db = cap.db
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  const reg = async (code: string) => (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES (${code}, ${code}) RETURNING id::text AS id`)[0]!.id
  region.r1 = await reg('uo-r1')
  region.r2 = await reg('uo-r2')
  const mkUnit = async (code: 'A' | 'B' | 'C' | 'D', r: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${r}::uuid, ${'uo.' + code}::ltree, ${'uo' + code}, ${'Unit ' + code}, 'bu', true) RETURNING id::text AS id`
    )[0]!.id
  unit.A = await mkUnit('A', region.r1)
  unit.B = await mkUnit('B', region.r1)
  unit.C = await mkUnit('C', region.r2)
  unit.D = await mkUnit('D', region.r1)
  const mk = async (key: Who, role: string, r: string, u: string, signedIn = true) => {
    who[key] = (
      await t.client<{ id: string }[]>`
        INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
        VALUES (${'oid-uo-' + key}, ${key + '@uo.test'}, ${'Person ' + key}, ${role}, ${r}::uuid, ${u}::uuid, true, ${signedIn ? NOW.toISOString() : null}::timestamptz)
        RETURNING id::text AS id`
    )[0]!.id
  }
  await mk('platform', 'platform-admin', region.r1, unit.A)
  await mk('adminR1', 'admin', region.r1, unit.A)
  await mk('adminR2', 'admin', region.r2, unit.C)
  await mk('ownerA', 'developer', region.r1, unit.A)
  await mk('finance', 'developer', region.r1, unit.B)
  await mk('finOps', 'developer', region.r1, unit.B)
  await mk('mgr', 'developer', region.r1, unit.A)
  await mk('pA1', 'developer', region.r1, unit.A)
  await mk('pA2', 'developer', region.r1, unit.A)
  await mk('pB', 'developer', region.r1, unit.B)
  await mk('dev', 'developer', region.r1, unit.B)
  await mk('pD', 'developer', region.r1, unit.D)
  await t.client`INSERT INTO report_access_grant (teammate_id, permission) VALUES (${who.finance}::uuid, 'finance')`
  await t.client`INSERT INTO report_access_grant (teammate_id, permission) VALUES (${who.finOps}::uuid, 'finance'), (${who.finOps}::uuid, 'operational')`
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.A}::uuid, ${who.ownerA}::uuid)`

  const mkProject = async (code: string, u: string, r: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
        VALUES (${code}, ${'h' + code}, ${'Project ' + code}, 'internal', ${r}::uuid, ${u}::uuid) RETURNING id::text AS id`
    )[0]!.id
  proj.over = await mkProject('UOOVER', unit.A, region.r1)
  proj.nobudget = await mkProject('UONOB', unit.A, region.r1)
  proj.other = await mkProject('UOOTHER', unit.B, region.r1)
  proj.d = await mkProject('UOD', unit.D, region.r1)
  await t.client`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${proj.over}::uuid, ${who.mgr}::uuid, tstzrange(${NOW.toISOString()}::timestamptz - interval '30 days', NULL), 'manager')`
  const [seed] = await t.client<{ id: string }[]>`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  await t.client`
    INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${proj.over}::uuid, NULL, 100, tstzrange('2026-11-01T00:00:00Z'::timestamptz, NULL), 'baseline', ${seed!.id}::uuid)`

  for (let d = 1; d <= 19; d++) {
    const day = `2026-11-${String(d).padStart(2, '0')}`
    await rollup('mgr', day, 10, proj.over)
    await rollup('pA1', day, 5, proj.over)
    await rollup('pA1', day, 1, proj.nobudget)
    await rollup('pA1', day, 2, null)
    await rollup('pA2', day, 3, null)
    await rollup('pB', day, 4, proj.other)
    await rollup('pB', day, 1, null)
    await rollup('adminR2', day, 2, null)
  }

  // why(invariant): unit A is billed for what it used, so the budget lane and the usage lane agree on it; unit B is never billed, so none of its usage counts.
  const billedDays = [
    ...Array.from({ length: 31 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`),
    ...Array.from({ length: 19 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`),
  ]
  // why(invariant): unit D is billed $10 a day and uses $30 a day, so its bill and its usage disagree on purpose.
  for (let d = 1; d <= 19; d++) {
    const day = `2026-11-${String(d).padStart(2, '0')}`
    await t.client`INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd) VALUES (${day}::date, 'day', 'claude-code', 'metered', ${region.r1}::uuid, ${unit.D}::uuid, 10)`
    await rollup('pD', day, 30, proj.d)
  }
  for (const day of billedDays) {
    await t.client`INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd) VALUES (${day}::date, 'day', 'claude-code', 'metered', ${region.r1}::uuid, ${unit.A}::uuid, ${day.startsWith('2026-10') ? 11 : 21})`
    await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('anthropic', ${day}::date, ${NOW.toISOString()}::timestamptz)`
  }

  // why(invariant): the project's live events, the lane the project page reads, so the need and the page total the same.
  for (const key of ['mgr', 'pA1'] as const) {
    const instanceId = randomUUID()
    await t.db.insert(schema.instanceAttestation).values({
      instanceId,
      principalOid: 'oid-uo-' + key,
      teammateId: who[key],
      projectCodeHash: 'hUOOVER',
      rawProjectCode: 'UOOVER',
      tool: 'claude-code',
      tsStart: new Date('2026-10-01T00:00:00Z'),
      regionId: region.r1,
      orgUnitId: unit.A,
    })
    for (let d = 1; d <= 19; d++) {
      await t.db.insert(schema.attributionRecord).values({
        instanceId,
        claudeSessionId: `uo-${key}-${d}`,
        teammateId: who[key],
        regionId: region.r1,
        orgUnitId: unit.A,
        projectId: proj.over,
        costOwningUnitId: unit.A,
        tool: 'claude-code',
        model: 'opus',
        tokenType: 'output',
        tokens: 0n,
        costUsd: key === 'mgr' ? '10' : '5',
        fidelityTier: 'tier-1',
        costBasis: 'estimated',
        tsEvent: new Date(`2026-11-${String(d).padStart(2, '0')}T12:00:00.000Z`),
        sourceRunId: randomUUID(),
      })
    }
  }
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  held.db = null
  await cap?.end()
  await stopTestDb(t)
}, 30_000)

const sess = (key: Who, role: string, r: string): Session =>
  ({ teammateId: who[key], email: `${key}@uo.test`, displayName: `Person ${key}`, role, regionId: r, orgPath: 'uo', issuedAt: new Date().toISOString() }) as Session

const asRole: Record<Who, [string, string]> = {
  platform: ['platform-admin', 'r1'],
  adminR1: ['admin', 'r1'],
  adminR2: ['admin', 'r2'],
  ownerA: ['developer', 'r1'],
  finance: ['developer', 'r1'],
  finOps: ['developer', 'r1'],
  mgr: ['developer', 'r1'],
  pA1: ['developer', 'r1'],
  pA2: ['developer', 'r1'],
  pB: ['developer', 'r1'],
  dev: ['developer', 'r1'],
  pD: ['developer', 'r1'],
}

function ev(key: Who, o: { method?: string; ccId?: string; code?: string; body?: unknown; query?: Record<string, string> } = {}): H3Event {
  const [role, r] = asRole[key]
  const e = routeEvent({
    method: o.method ?? 'GET',
    session: sess(key, role, region[r as 'r1' | 'r2']),
    params: { ...(o.ccId ? { ccId: o.ccId } : {}), ...(o.code ? { code: o.code } : {}) },
    body: o.body,
    query: o.query,
  })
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

describe('unit opening (screen A) reads', () => {
  it('the head names the unit and gives a server-built sentence', async () => {
    const h = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
    expect(h.unitName).toBe('Unit A')
    expect(h.sentence).toContain('Unit A')
    expect(h.days.length).toBeGreaterThan(0)
  })

  it('an owner reads their own unit only; another unit and another region answer 403', async () => {
    expect(await status(headGet(ev('ownerA', { ccId: unit.A })))).toBe(200)
    expect(await status(headGet(ev('ownerA', { ccId: unit.B })))).toBe(403)
    expect(await status(headGet(ev('ownerA', { ccId: unit.C })))).toBe(403)
    expect(await status(detailGet(ev('ownerA', { ccId: unit.B })))).toBe(403)
  })

  it('a region admin reads every region and may act only in their own; a developer with no grant reads nothing', async () => {
    expect(await status(headGet(ev('adminR1', { ccId: unit.B })))).toBe(200)
    expect(await status(headGet(ev('adminR1', { ccId: unit.C })))).toBe(200)
    const own = (await detailGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningDetail
    expect(own.canAct).toBe(true)
    const other = (await detailGet(ev('adminR1', { ccId: unit.C }))) as UnitOpeningDetail
    expect([other.canAct, other.canSeeLimits]).toEqual([false, false])
    expect(await status(headGet(ev('dev', { ccId: unit.B })))).toBe(403)
  })

  it('the detail ranks a project over budget and the untagged work, and the owner may act', async () => {
    const d = (await detailGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningDetail
    expect(d.canAct).toBe(true)
    expect(d.canSeeLimits).toBe(false)
    expect(d.needs.length).toBeLessThanOrEqual(3)
    const kinds = d.needs.map((n) => n.kind)
    expect(kinds).toContain('project-over-budget')
    expect(kinds).toContain('no-project')
    const over = d.needs.find((n) => n.kind === 'project-over-budget')
    expect(over && over.kind === 'project-over-budget' ? over.projectId : null).toBe(proj.over)
  })

  it('a finance-only reader has no Business Unit view (403); one who also holds the operational grant sees it with no way to act', async () => {
    expect(await status(detailGet(ev('finance', { ccId: unit.A })))).toBe(403)
    expect(await status(headGet(ev('finance', { ccId: unit.A })))).toBe(403)
    const d = (await detailGet(ev('finOps', { ccId: unit.A }))) as UnitOpeningDetail
    expect(d.canAct).toBe(false)
  })
})

// why(invariant): the burn's own window for this month through the settled day (19 Nov at the test clock), the figure the Business Unit report shows.
const BURN_WINDOW = { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-11-20T00:00:00.000Z' }
const NO_BILL_WORDS = /none of|counts against|\bbills?\b/i

describe('one lane on the opening', () => {
  it('the head and the detail total the same for one seeded unit, on the burn lane', async () => {
    const h = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
    const d = (await detailGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningDetail
    expect(h.spentUsd).toBeCloseTo(16 * 19, 2)
    expect(h.byTool.reduce((a, x) => a + x.usd, 0)).toBeCloseTo(h.spentUsd, 2)
    const tool = d.changes.movers.find((m) => m.kind === 'tool')
    expect(tool?.nowUsd).toBeCloseTo(h.spentUsd, 2)
  })

  it('a unit whose bill and usage disagree: the head, the by-tool totals and the tool changes follow the usage', async () => {
    const h = (await headGet(ev('adminR1', { ccId: unit.D }))) as UnitOpeningHead
    const d = (await detailGet(ev('adminR1', { ccId: unit.D }))) as UnitOpeningDetail
    expect(h.spentUsd).toBeCloseTo(570, 2)
    expect(h.byTool).toEqual([{ tool: 'anthropic', label: 'Claude', usd: 570, estimated: false }])
    const tool = d.changes.movers.find((m) => m.kind === 'tool')
    expect(tool?.nowUsd).toBeCloseTo(570, 2)
    expect(d.changes.movers.every((m) => m.kind === 'tool')).toBe(true)
    expect(d.changes.sentence).not.toContain('explain')
    expect(d.changes.sentence).not.toMatch(NO_BILL_WORDS)
    expect(d.changes.sentence).toContain('in usage by tool')
  })

  it('a unit with no bill at all still shows its usage: Claude is above zero and the opening never says nothing counts', async () => {
    const h = (await headGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningHead
    const d = (await detailGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningDetail
    const billed = await t.client`SELECT 1 FROM billed_unit_daily WHERE cost_owning_unit_id = ${unit.B}::uuid`
    expect(billed.length).toBe(0)
    expect(h.spentUsd).toBeCloseTo(4 * 19, 2)
    const claude = h.byTool.find((x) => x.tool === 'anthropic')
    expect(claude?.usd).toBeGreaterThan(0)
    expect(h.byTool.reduce((a, x) => a + x.usd, 0)).toBeCloseTo(h.spentUsd, 2)
    expect(h.sentence).not.toMatch(NO_BILL_WORDS)
    expect(d.changes.movers.find((m) => m.kind === 'tool')?.nowUsd).toBeCloseTo(h.spentUsd, 2)
    const none = d.needs.find((n) => n.kind === 'no-project')
    expect(none?.dollars).toBeCloseTo(19, 2)
    expect(none?.line).toMatch(/^\$19 of work by people in this unit is on no project \(\d+ (person|people)\)\. Untagged work counts in no Business Unit until it is tagged, so the usage below leaves it out\.$/)
  })

  it('the no-project need leaves out provider-reported usage, which already counts in the person\'s unit', async () => {
    await rollup('pB', '2026-11-06', 50, null, 'provider-usage')
    try {
      const d = (await detailGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningDetail
      expect(d.needs.find((n) => n.kind === 'no-project')?.dollars).toBeCloseTo(19, 2)
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id = ${who.pB}::uuid AND day = '2026-11-06'::date AND usage_provenance = 'provider-usage'`
    }
  })

  it('a unit with attributed usage on budgeted projects never reads as "none of it counts against a budget"', async () => {
    const h = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
    expect(h.spentUsd).toBeGreaterThan(0)
    expect(h.sentence).not.toMatch(NO_BILL_WORDS)
    const d = (await detailGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningDetail
    expect(d.changes.sentence).not.toMatch(NO_BILL_WORDS)
    expect(JSON.stringify(d.changes)).not.toMatch(/Monthly bills|daily bill/i)
  })

  it('the head total equals the unit burn for the same unit and days, wherever else the people sit or tag', async () => {
    await rollup('pA2', '2026-11-04', 7, proj.other)
    await rollup('pB', '2026-11-05', 6, proj.over)
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2026-11-06'::date, tm.id, tm.region_id, tm.org_unit_id, NULL, NULL, 'claude-code', 'claude-opus-4', 'provider-usage', 'own-tag', 3, 0, 777
        FROM teammate tm WHERE tm.id = ${who.pA2}::uuid`
    try {
      for (const u of [unit.A, unit.B, unit.D]) {
        const burn = await fetchCostCentreBurnDrill(t.db as never, u, BURN_WINDOW)
        const h = (await headGet(ev('platform', { ccId: u }))) as UnitOpeningHead
        expect(h.spentUsd).toBeCloseTo(burn.burnUsd, 2)
        expect(h.byTool.reduce((a, x) => a + x.usd, 0)).toBeCloseTo(burn.burnUsd, 2)
        const last = [...h.days].reverse().find((x) => x.cumulativeActualUsd !== null)
        expect(last?.cumulativeActualUsd).toBeCloseTo(burn.burnUsd, 2)
        expect(burn.burnUsd).toBeGreaterThan(0)
      }
      const burnA = await fetchCostCentreBurnDrill(t.db as never, unit.A, BURN_WINDOW)
      expect(burnA.burnUsd).toBeCloseTo(16 * 19 + 6 + 3, 2)
      const placed = await t.client<{ usd: string }[]>`
        SELECT SUM(r.cost_usd)::text AS usd FROM usage_rollup_daily r JOIN teammate tm ON tm.id = r.teammate_id
         WHERE tm.org_unit_id = ${unit.A}::uuid AND r.day >= '2026-11-01'::date AND r.day < '2026-11-20'::date`
      expect(Number(placed[0]!.usd)).not.toBeCloseTo(burnA.burnUsd, 2)
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE (teammate_id = ${who.pA2}::uuid AND day = '2026-11-04'::date AND project_id = ${proj.other}::uuid) OR (teammate_id = ${who.pB}::uuid AND day = '2026-11-05'::date AND project_id = ${proj.over}::uuid) OR record_count = 777`
    }
  })

  it('the head budget is the figure the burn panel compares to: the roll-up of the unit\'s project budgets, whatever the run date', async () => {
    const [seed] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM audit_event WHERE event_type = 'seed' LIMIT 1`
    await t.client`
      INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${proj.nobudget}::uuid, NULL, 50, tstzrange('2026-11-01T00:00:00Z'::timestamptz, NULL), 'baseline', ${seed!.id}::uuid)`
    try {
      const h = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
      const allocation = await fetchCostCentreAllocation(t.db as never, unit.A, calendarMonthWindow(NOW))
      expect(allocation).toBeGreaterThanOrEqual(50)
      expect(h.budgetUsd).toBe(allocation)
      expect(h.sentence).toContain(`$${allocation.toLocaleString('en-US')} budget`)
      const b = (await headGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningHead
      expect(b.budgetUsd).toBeNull()
    } finally {
      await t.client`DELETE FROM allocation WHERE scope_id = ${proj.nobudget}::uuid AND scope_type = 'project'`
    }
  })

  it('splits tools as the burn panel does: Copilot tool ids land in GitHub Copilot, not Claude', async () => {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2026-11-07'::date, tm.id, tm.region_id, tm.org_unit_id, ${unit.A}::uuid, ${proj.over}::uuid, x.tool, 'otel', 'own-tag', x.usd, 0, 888
        FROM teammate tm, (VALUES ('copilot-cli', 5), ('copilot-agent', 4)) AS x(tool, usd) WHERE tm.id = ${who.mgr}::uuid`
    try {
      const burn = await fetchCostCentreBurnDrill(t.db as never, unit.A, BURN_WINDOW)
      const h = (await headGet(ev('platform', { ccId: unit.A }))) as UnitOpeningHead
      expect(burn.vendor.copilotUsd).toBeCloseTo(9, 2)
      expect(h.byTool.find((x) => x.tool === 'github')?.usd).toBeCloseTo(burn.vendor.copilotUsd, 2)
      expect(h.byTool.find((x) => x.tool === 'anthropic')?.usd).toBeCloseTo(burn.vendor.claudeUsd, 2)
      expect(h.byTool.reduce((a, x) => a + x.usd, 0)).toBeCloseTo(burn.burnUsd, 2)
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE record_count = 888`
    }
  })

  // why(invariant): Microsoft 365 credits with no price, on the burn's own rows; a usage_unit_daily row under another unit (stale) must not hide them.
  async function withUnpricedM365(fn: () => Promise<void>): Promise<void> {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = true WHERE key = 'policy'`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count, credits)
      SELECT '2026-11-03'::date, tm.id, tm.region_id, tm.org_unit_id, ${unit.A}::uuid, ${proj.over}::uuid, 'm365-copilot', 'provider-usage', 'own-tag', 0, 0, 999, 500
        FROM teammate tm WHERE tm.id = ${who.pA1}::uuid`
    await t.client`
      INSERT INTO usage_unit_daily (day, tool, region_id, cost_owning_unit_id, usage_provenance, basis, cost_usd, tokens, record_count, credits)
      VALUES ('2026-11-03'::date, 'm365-copilot', ${region.r1}::uuid, ${unit.B}::uuid, 'provider-usage', 'own-tag', 0, 0, 1, 500)`
    try {
      await fn()
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE record_count = 999`
      await t.client`DELETE FROM usage_unit_daily WHERE tool = 'm365-copilot'`
      await t.client`DELETE FROM m365_tenant WHERE tenant_id = '9a1e0000-0000-4000-8000-0000000000f1'`
      await t.client`UPDATE preview_feature_setting SET m365_copilot = false WHERE key = 'policy'`
    }
  }

  it('with Microsoft dollars unpriced on the unit\'s own rows the head says at least, even when the aggregate table is stale; no forecast or budget verdict', async () => {
    await withUnpricedM365(async () => {
      const h = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
      expect(h.sentence).toMatch(/has at least \$[\d,]+ of its \$[\d,]+ budget so far this month, to 19 Nov\./)
      expect(h.sentence).toContain('dollars incomplete: no credit price for 2026-11')
      expect(h.sentence).not.toMatch(/heading for|inside the budget|passes/)
      expect(h.forecastUsd).toBeNull()
      expect(h.passesBudgetOn).toBeNull()
      expect(h.notes).toContain('dollars incomplete: no credit price for 2026-11')
      expect(h.chartSentence).toContain('At least')
      const other = (await headGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningHead
      expect(other.sentence).not.toContain('at least')
    })
  })

  it('Codex native credits do not count as Microsoft credits or suppress the unit forecast', async () => {
    const before = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
    expect(before.forecastUsd).not.toBeNull()
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count, credits)
      SELECT '2026-11-03'::date, tm.id, tm.region_id, tm.org_unit_id, ${unit.A}::uuid, ${proj.over}::uuid,
             'codex', 'api-reconciled', 'own-tag', 0, 0, 998, 500
        FROM teammate tm WHERE tm.id = ${who.pA1}::uuid`
    try {
      const after = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
      const [credits] = await t.db.execute<M365AggregateRow>(sql`
        SELECT ${m365Aggregates(sql`u.day`)}
        FROM usage_rollup_daily u WHERE u.record_count = 998`)
      expect(credits).toMatchObject({ m365_credits: '0', m365_unpriced_credits: '0' })
      expect(after.forecastUsd).toBe(before.forecastUsd)
      expect(after.notes.join(' ')).not.toContain('credit price')
      expect(after.sentence).not.toContain('at least')
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE record_count = 998`
    }
  })

  it('labels Codex USD as attributed usage across local and provider-reconciled amounts', async () => {
    const insert = (provenance: string, usd: number) => t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2026-11-03'::date, tm.id, tm.region_id, tm.org_unit_id, ${unit.A}::uuid, ${proj.over}::uuid,
             'codex', ${provenance}, 'own-tag', ${usd}, 10, 997
        FROM teammate tm WHERE tm.id = ${who.pA1}::uuid`
    try {
      await insert('api-reconciled', 20)
      const read = async () => ((await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead)
        .byTool.find((row) => row.tool === 'openai')
      expect(await read()).toMatchObject({ usd: 20, estimated: false, basis: 'attributed' })
      await insert('otel-emitted', 5)
      expect(await read()).toMatchObject({ usd: 25, estimated: false, basis: 'attributed' })
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE record_count = 997`
    }
  })

  it('unpriced credits in last month do not suppress this month\'s forecast; the grey line is disclosed', async () => {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count, credits)
      SELECT '2026-10-05'::date, tm.id, tm.region_id, tm.org_unit_id, ${unit.A}::uuid, ${proj.over}::uuid, 'm365-copilot', 'provider-usage', 'own-tag', 0, 0, 999, 500
        FROM teammate tm WHERE tm.id = ${who.pA1}::uuid`
    await t.client`UPDATE preview_feature_setting SET m365_copilot = true WHERE key = 'policy'`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
    try {
      const h = (await headGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningHead
      expect(h.forecastUsd).not.toBeNull()
      expect(h.sentence).not.toContain('at least')
      expect(h.notes.join(' ')).toContain('last-month line is a lower bound')
      expect(h.notes.join(' ')).toContain('no credit price for 2026-10')
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE record_count = 999`
      await t.client`DELETE FROM m365_tenant WHERE tenant_id = '9a1e0000-0000-4000-8000-0000000000f1'`
      await t.client`UPDATE preview_feature_setting SET m365_copilot = false WHERE key = 'policy'`
    }
  })

  it('the tool changes leave Microsoft out, with the reason, while its credits are unpriced', async () => {
    await withUnpricedM365(async () => {
      await t.client`
        INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count, credits)
        SELECT '2026-10-05'::date, tm.id, tm.region_id, tm.org_unit_id, ${unit.A}::uuid, ${proj.over}::uuid, 'm365-copilot', 'provider-usage', 'own-tag', 12, 0, 999, 0
          FROM teammate tm WHERE tm.id = ${who.pA1}::uuid`
      const d = (await detailGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningDetail
      expect(d.changes.movers.some((m) => m.key === 'microsoft')).toBe(false)
      expect(d.changes.incompleteNote).toBe('Microsoft 365 Copilot is not compared: dollars incomplete: no credit price for 2026-11.')
    })
  })

  it('names its period: the month to the last settled day', async () => {
    const h = (await headGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningHead
    expect(h.settledThrough).toBe('2026-11-19')
    expect(h.chartSentence).toContain('spent to 19 Nov')
  })

  it('a bill never changes the opening: a stray bill row, a gap in the provider pull and a monthly bill leave it as it was', async () => {
    const before = (await headGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningHead
    const beforeD = (await detailGet(ev('adminR1', { ccId: unit.D }))) as UnitOpeningDetail
    await t.client`INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd) VALUES ('2026-11-02'::date, 'day', 'claude-code', 'metered', ${region.r1}::uuid, ${unit.B}::uuid, 0.3)`
    await t.client`INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd) VALUES ('2026-10-01'::date, 'month', 'copilot-cli', 'metered', ${region.r1}::uuid, ${unit.D}::uuid, 500)`
    const [saved] = await t.client<{ covered_at: string }[]>`SELECT covered_at::text AS covered_at FROM billed_day_coverage WHERE provider = 'anthropic' AND day = '2026-11-05'::date`
    await t.client`DELETE FROM billed_day_coverage WHERE provider = 'anthropic' AND day = '2026-11-05'::date`
    try {
      const after = (await headGet(ev('adminR1', { ccId: unit.B }))) as UnitOpeningHead
      expect(after).toEqual(before)
      const afterD = (await detailGet(ev('adminR1', { ccId: unit.D }))) as UnitOpeningDetail
      expect(afterD.changes).toEqual(beforeD.changes)
    } finally {
      await t.client`DELETE FROM billed_unit_daily WHERE cost_owning_unit_id = ${unit.B}::uuid`
      await t.client`DELETE FROM billed_unit_daily WHERE cost_owning_unit_id = ${unit.D}::uuid AND grain = 'month'`
      await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('anthropic', '2026-11-05'::date, ${saved!.covered_at}::timestamptz)`
    }
  })

  it('the project need totals what the project page reads, and names a missing manager once', async () => {
    const page = (await completeProjectSpend(t.db as never, calendarMonthWindow(NOW), { projectIds: [proj.over] })).get(proj.over)!.costUsd
    expect(page).toBeCloseTo(15 * 19, 2)
    const d = (await detailGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningDetail
    const over = d.needs.find((n) => n.kind === 'project-over-budget')!
    expect(over.line).toContain(`$${Math.round(page).toLocaleString('en-US')} of $100`)
    expect(over.line).not.toContain('no manager')
    expect(over.line).toContain('own project budget')
  })
})

describe('claims the opening may and may not make', () => {
  it('while assigned usage is being rebuilt, the Needs card names its live-total basis and the project page says it is updating', async () => {
    await rollupAssigned('pA2', '2026-11-03', 40, proj.over)
    await t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason) VALUES ('uo-rebuild', NULL, '2026-11-03'::date, '2026-11-03'::date, 'test')`
    try {
      const page = await projectPageGet(ev('mgr', { code: 'UOOVER', query: { month: '2026-11' } }))
      const d = (await detailGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningDetail
      const over = d.needs.find((n) => n.kind === 'project-over-budget')!
      expect(over.line).toContain("live total of all the project's usage by anyone in any unit")
      expect(over.line).toContain("the project page's figure can differ while assigned usage is still being worked out")
      expect(JSON.stringify(page)).toContain('"state":"updating"')
    } finally {
      await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'uo-rebuild'`
      await t.client`DELETE FROM usage_rollup_daily WHERE basis = 'assigned' AND project_id = ${proj.over}::uuid`
    }
  })
})

describe('ask the manager', () => {
  it('sends the project manager a notice once, and a second press sends nothing more; the audit row names the unit', async () => {
    const first = await askPost(ev('ownerA', { method: 'POST', ccId: unit.A, body: { projectId: proj.over } }))
    expect(first).toEqual({ asked: 1, alreadyAsked: 0, noManager: false })
    const again = await askPost(ev('ownerA', { method: 'POST', ccId: unit.A, body: { projectId: proj.over } }))
    expect(again).toEqual({ asked: 0, alreadyAsked: 1, noManager: false })
    const items = await t.client`SELECT 1 FROM inbox_item WHERE recipient_teammate_id = ${who.mgr}::uuid AND category = 'sent-to-you'`
    expect(items).toHaveLength(1)
    const audits = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'unit-asked-project-manager' AND subject_id = ${unit.A}::uuid AND actor_teammate_id = ${who.ownerA}::uuid`
    expect(audits).toHaveLength(2)
  })

  it('a project of another unit answers 404 and sends nothing; a project with no manager says so', async () => {
    expect(await status(askPost(ev('ownerA', { method: 'POST', ccId: unit.A, body: { projectId: proj.other } })))).toBe(404)
    const none = await askPost(ev('ownerA', { method: 'POST', ccId: unit.A, body: { projectId: proj.nobudget } }))
    expect(none).toEqual({ asked: 0, alreadyAsked: 0, noManager: true })
  })

  it('the owner of one unit cannot ask about another unit, a developer cannot ask at all, and a bad body is 400', async () => {
    expect(await status(askPost(ev('ownerA', { method: 'POST', ccId: unit.B, body: { projectId: proj.other } })))).toBe(403)
    expect(await status(askPost(ev('dev', { method: 'POST', ccId: unit.B, body: { projectId: proj.other } })))).toBe(403)
    expect(await status(askPost(ev('ownerA', { method: 'POST', ccId: unit.A, body: { projectId: 'nope' } })))).toBe(400)
  })
})

describe('send the reminder', () => {
  it('reaches each person with untagged work once a day and says how many were skipped on the second press', async () => {
    const first = await remindPost(ev('ownerA', { method: 'POST', ccId: unit.A }))
    expect(first).toMatchObject({ sent: 2, alreadyToday: 0, more: 0 })
    const second = await remindPost(ev('ownerA', { method: 'POST', ccId: unit.A }))
    expect(second).toMatchObject({ sent: 0, alreadyToday: 2, more: 0 })
    for (const p of ['pA1', 'pA2'] as const) {
      const items = await t.client`SELECT 1 FROM inbox_item WHERE recipient_teammate_id = ${who[p]}::uuid AND category = 'sent-to-you'`
      expect(items).toHaveLength(1)
    }
    const audits = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'unit-tagging-reminder-sent' AND subject_id = ${unit.A}::uuid`
    expect(audits).toHaveLength(2)
  })

  it('does not reach a person whose only untagged usage is provider-reported, which cannot carry a project tag', async () => {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
      VALUES ('oid-uo-provider-only', 'provider-only@uo.test', 'Provider only', 'developer', ${region.r1}::uuid, ${unit.A}::uuid, true, ${NOW.toISOString()}::timestamptz)
      RETURNING id::text AS id`
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
      VALUES ('2026-11-06'::date, ${p!.id}::uuid, ${region.r1}::uuid, ${unit.A}::uuid, NULL, 'claude-code', 'provider-usage', 'none', 40, 0, 1)`
    try {
      const r = await remindPost(ev('ownerA', { method: 'POST', ccId: unit.A }))
      expect(r).toMatchObject({ sent: 0 })
      const items = await t.client`SELECT 1 FROM inbox_item WHERE recipient_teammate_id = ${p!.id}::uuid AND category = 'sent-to-you'`
      expect(items).toHaveLength(0)
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id = ${p!.id}::uuid`
      await t.client`DELETE FROM teammate WHERE id = ${p!.id}::uuid`
    }
  })

  it('does not reach the person pressing it or anyone in another unit, and refuses a non-owner and a foreign region', async () => {
    const rows = await t.client`SELECT 1 FROM inbox_item WHERE recipient_teammate_id IN (${who.ownerA}::uuid, ${who.pB}::uuid) AND category = 'sent-to-you'`
    expect(rows).toHaveLength(0)
    expect(await status(remindPost(ev('dev', { method: 'POST', ccId: unit.A })))).toBe(403)
    expect(await status(remindPost(ev('adminR2', { method: 'POST', ccId: unit.A })))).toBe(403)
    expect(await status(remindPost(ev('ownerA', { method: 'POST', ccId: unit.B })))).toBe(403)
    expect(await status(remindPost(ev('adminR1', { method: 'POST', ccId: unit.A })))).toBe(200)
  })
})

describe('who stands behind the spend (screen B)', () => {
  it('splits a unit into covered, above, no budget and no project, and names the largest fix', async () => {
    const r = (await backingGet(ev('platform'))) as UnitBacking
    const a = r.units.find((u) => u.unitId === unit.A)!
    expect(a.buckets.covered).toBeCloseTo(100, 1)
    expect(a.buckets.above).toBeCloseTo((10 + 5) * 19 - 100, 1)
    expect(a.buckets['no-budget']).toBeCloseTo(19, 1)
    expect(a.buckets['no-project']).toBeCloseTo((2 + 3) * 19, 1)
    expect(a.totalUsd).toBeCloseTo(Object.values(a.buckets).reduce((s, n) => s + n, 0), 1)
    expect(a.fix.kind).toBe('above')
    expect(r.units.map((u) => u.unitId).sort()).toEqual([unit.A, unit.B, unit.C, unit.D].sort())
  })

  it('the five kinds add up to the unit spend, and not broken down yet holds only provider-reported spend of people who have not signed in', async () => {
    const [ghost] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
      VALUES ('oid-uo-nbd', 'nbd@uo.test', 'Not signed in', 'developer', ${region.r2}::uuid, ${unit.C}::uuid, true, NULL) RETURNING id::text AS id`
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2026-11-05'::date, tm.id, tm.region_id, tm.org_unit_id, NULL, 'claude-code', 'provider-usage', 'none', 26500, 0, 1 FROM teammate tm WHERE tm.id = ${ghost!.id}::uuid`
    const r = (await backingGet(ev('platform'))) as UnitBacking
    for (const u of r.units) {
      expect(Object.values(u.buckets).reduce((s, n) => s + n, 0)).toBeCloseTo(u.totalUsd, 1)
    }
    const c = r.units.find((u) => u.unitId === unit.C)!
    expect(c.buckets['not-broken-down']).toBeCloseTo(26500, 1)
    expect(c.buckets['no-project']).toBeCloseTo(2 * 19, 1)
    expect(c.fix.kind).toBe('not-broken-down')
    expect(c.fix.line).toBe('$26,500 reported by the provider for 1 person who has not signed in, with no project yet.')
    const a = r.units.find((u) => u.unitId === unit.A)!
    expect(a.buckets['not-broken-down']).toBe(0)
  })

  it('sorts by spend with no budget behind it', async () => {
    const r = (await backingGet(ev('platform'))) as UnitBacking
    const un = r.units.map((u) => u.unbackedUsd)
    expect([...un].sort((x, y) => y - x)).toEqual(un)
  })

  it('an owner sees their unit only; a region admin sees every region and may act only in their own', async () => {
    const owner = (await backingGet(ev('ownerA'))) as UnitBacking
    expect(owner.units.map((u) => u.unitId)).toEqual([unit.A])
    expect(owner.units[0]!.canAct).toBe(true)
    const admin = (await backingGet(ev('adminR1'))) as UnitBacking
    const everyone = (await backingGet(ev('platform'))) as UnitBacking
    expect(admin.units.map((u) => u.unitId).sort()).toEqual(everyone.units.map((u) => u.unitId).sort())
    expect(admin.units.find((u) => u.unitId === unit.C)!.canAct).toBe(false)
    expect(admin.units.find((u) => u.unitId === unit.B)!.canAct).toBe(true)
  })

  it('a finance-only reader and a developer with no grant are refused; finance with the operational grant sees units and has no button', async () => {
    expect(await status(backingGet(ev('finance')))).toBe(403)
    expect(await status(backingGet(ev('dev')))).toBe(403)
    const f = (await backingGet(ev('finOps'))) as UnitBacking
    const everyone = (await backingGet(ev('platform'))) as UnitBacking
    expect(f.units.map((u) => u.unitId).sort()).toEqual(everyone.units.map((u) => u.unitId).sort())
    expect(f.units.map((u) => u.unitId)).toContain(unit.C)
    expect(f.units.every((u) => !u.canAct)).toBe(true)
  })

  it('pages: a limit of one returns one row and the next offset', async () => {
    const r = (await backingGet(ev('platform', { query: { limit: '1' } }))) as UnitBacking
    expect(r.units).toHaveLength(1)
    expect(r.nextOffset).toBe(1)
    expect(await status(backingGet(ev('platform', { query: { limit: '26' } })))).toBe(400)
  })
})

describe('statements per request (at most 12 for every kind of caller)', () => {
  const counted = async (p: () => Promise<unknown>): Promise<number> => {
    cap.drain()
    await p()
    return cap.drain().length
  }
  const callers: Who[] = ['platform', 'adminR1', 'ownerA', 'finOps']
  it('counts every statement the volume gate counts, including set_config, with model spend present', async () => {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2026-09-05'::date, tm.id, tm.region_id, tm.org_unit_id, NULL, 'claude-code', 'claude-opus-4', 'provider-usage', 'own-tag', 300, 0, 1
        FROM teammate tm WHERE tm.id = ${who.pA1}::uuid`
    cap.drain()
    await headGet(ev('platform', { ccId: unit.A }))
    const all = cap.drain()
    expect(all.some((x) => /set_config/i.test(x.text))).toBe(true)
    expect(all.length).toBeLessThanOrEqual(12)
  })
  it.each(callers)('the head route, as %s', async (k) => {
    expect(await counted(() => headGet(ev(k, { ccId: unit.A })))).toBeLessThanOrEqual(12)
  })
  it.each(callers)('the detail route, as %s', async (k) => {
    expect(await counted(() => detailGet(ev(k, { ccId: unit.A })))).toBeLessThanOrEqual(12)
  })
  it.each(callers)('the backing route, as %s', async (k) => {
    expect(await counted(() => backingGet(ev(k)))).toBeLessThanOrEqual(12)
  })
  describe('with Microsoft 365 enabled and connected', () => {
    beforeAll(async () => {
      process.env.NUXT_PREVIEW_FEATURES = 'ai-budget,m365-copilot'
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true WHERE key = 'policy'`
      await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f2', 'Fixture 949') ON CONFLICT DO NOTHING`
    })
    afterAll(async () => {
      await t.client`DELETE FROM m365_tenant WHERE tenant_id = '9a1e0000-0000-4000-8000-0000000000f2'`
      await t.client`UPDATE preview_feature_setting SET m365_copilot = false WHERE key = 'policy'`
      process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
    })
    it('the switch is really on: a regional admin sees the limits, in another region too, and still may not act there', async () => {
      expect(((await detailGet(ev('adminR1', { ccId: unit.A }))) as UnitOpeningDetail).canSeeLimits).toBe(true)
      const other = (await detailGet(ev('adminR1', { ccId: unit.C }))) as UnitOpeningDetail
      expect([other.canAct, other.canSeeLimits]).toEqual([false, true])
    })
    it.each(callers)('the head route, as %s', async (k) => {
      expect(await counted(() => headGet(ev(k, { ccId: unit.A })))).toBeLessThanOrEqual(12)
    })
    it.each(callers)('the detail route, as %s', async (k) => {
      expect(await counted(() => detailGet(ev(k, { ccId: unit.A })))).toBeLessThanOrEqual(12)
    })
  })
})

describe('actions write in a fixed number of statements', () => {
  const counted = async (p: () => Promise<unknown>): Promise<number> => {
    cap.drain()
    await p()
    return cap.drain().length
  }
  const FIXED = 14

  it('a reminder to 40 people, and one older live reminder skipped, costs the same handful of statements', async () => {
    const ids: string[] = []
    for (let i = 0; i < 40; i++) {
      const [row] = await t.client<{ id: string }[]>`
        INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
        VALUES (${'oid-uo-bulk-' + i}, ${'bulk' + i + '@uo.test'}, ${'Bulk ' + i}, 'developer', ${region.r1}::uuid, ${unit.B}::uuid, true, ${NOW.toISOString()}::timestamptz)
        RETURNING id::text AS id`
      ids.push(row!.id)
      await t.client`
        INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
        SELECT '2026-11-10'::date, tm.id, tm.region_id, tm.org_unit_id, NULL, 'claude-code', 'otel', 'own-tag', 2, 0, 1 FROM teammate tm WHERE tm.id = ${row!.id}::uuid`
    }
    await t.client`
      INSERT INTO alert_notice (kind, subject_key, teammate_id, facts)
      VALUES ('sent-to-you', 'tagging-reminder:2026-11-18', ${ids[0]}::uuid, '{"line":"older"}'::jsonb)`
    let result: unknown
    const n = await counted(async () => {
      result = await remindPost(ev('platform', { method: 'POST', ccId: unit.B }))
    })
    expect(n).toBeLessThanOrEqual(FIXED)
    expect(result).toMatchObject({ sent: 40, alreadyToday: 1, more: 0 })
    const live = await t.client`SELECT 1 FROM alert_notice WHERE teammate_id = ${ids[0]}::uuid AND kind = 'sent-to-you' AND gone_at IS NULL`
    expect(live).toHaveLength(1)
  })

  it('asking several managers of one project costs the same handful of statements', async () => {
    for (const k of ['pA1', 'pA2', 'finOps'] as const) {
      await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES (${proj.nobudget}::uuid, ${who[k]}::uuid, tstzrange(${NOW.toISOString()}::timestamptz - interval '1 day', NULL), 'manager')`
    }
    let result: unknown
    const n = await counted(async () => {
      result = await askPost(ev('platform', { method: 'POST', ccId: unit.A, body: { projectId: proj.nobudget } }))
    })
    expect(n).toBeLessThanOrEqual(FIXED)
    expect(result).toEqual({ asked: 3, alreadyAsked: 0, noManager: false })
  })
})

describe('review fixes', () => {
  it('the reminder queues on one lock before it reads who has a live reminder', async () => {
    cap.drain()
    await remindPost(ev('platform', { method: 'POST', ccId: unit.A }))
    const texts = cap.drain().map((x) => x.text)
    const lock = texts.findIndex((x) => /pg_advisory_xact_lock/i.test(x))
    const read = texts.findIndex((x) => /tagging-reminder:%|tagging-reminder:%/.test(x) || /alert_notice/i.test(x))
    expect(lock).toBeGreaterThanOrEqual(0)
    expect(lock).toBeLessThan(read)
  })

  it('"Ask their managers" lists only projects the unit leads, and its money is only theirs', async () => {
    for (let d = 1; d <= 19; d++) {
      const day = `2026-11-${String(d).padStart(2, '0')}`
      await rollup('pA2', day, 50, proj.nobudget)
      await rollup('pA2', day, 10, proj.other)
    }
    const r = (await backingGet(ev('platform'))) as UnitBacking
    const a = r.units.find((u) => u.unitId === unit.A)!
    expect(a.fix.kind).toBe('ask')
    expect(a.fix.projectIds).toEqual([proj.nobudget])
    expect(a.fix.usd).toBeCloseTo(a.buckets['no-budget'], 1)
    expect(a.buckets['no-budget']).toBeCloseTo((50 + 1 + 10) * 19, 1)
    expect(a.fix.line).toContain('projects with no budget in all')
    expect(a.fix.projects.map((x) => x.id)).toEqual([proj.nobudget])
  })

  it('a region admin who cannot open a project is not told its name and cannot ask its managers', async () => {
    await t.client`UPDATE project SET region_id = ${region.r2}::uuid WHERE id = ${proj.nobudget}::uuid`
    try {
      const asAdmin = ((await backingGet(ev('adminR1'))) as UnitBacking).units.find((u) => u.unitId === unit.A)!
      expect(asAdmin.fix.projects).toEqual([])
      expect(asAdmin.fix.projectIds).toEqual([])
      expect(await status(askPost(ev('adminR1', { method: 'POST', ccId: unit.A, body: { projectId: proj.nobudget } })))).toBe(404)
      const asOwner = ((await backingGet(ev('ownerA'))) as UnitBacking).units.find((u) => u.unitId === unit.A)!
      expect(asOwner.fix.projects.map((x) => x.id)).toEqual([proj.nobudget])
      expect(await status(askPost(ev('ownerA', { method: 'POST', ccId: unit.A, body: { projectId: proj.nobudget } })))).toBe(200)
    } finally {
      await t.client`UPDATE project SET region_id = ${region.r1}::uuid WHERE id = ${proj.nobudget}::uuid`
    }
  })

  it('a manager who is inactive or has never signed in is neither offered nor counted', async () => {
    const [ghost] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
      VALUES ('oid-uo-ghost', 'ghost@uo.test', 'Ghost', 'developer', ${region.r1}::uuid, ${unit.A}::uuid, true, NULL) RETURNING id::text AS id`
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES (${proj.over}::uuid, ${ghost!.id}::uuid, tstzrange(${NOW.toISOString()}::timestamptz - interval '1 day', NULL), 'manager')`
    const d = (await detailGet(ev('ownerA', { ccId: unit.A }))) as UnitOpeningDetail
    const over = d.needs.find((n) => n.kind === 'project-over-budget')
    expect(over && over.kind === 'project-over-budget' ? [over.managerCount, over.askLabel] : null).toEqual([1, 'Ask Person mgr'])
  })
})

describe('agent run cost in the Needs card and the manager notice (C5)', () => {
  const ON = 'https://acct.blob.core.windows.net/exports'
  const FOUNDRY_AGENT = '9a1e0000-0000-4000-8000-0000000000c1'
  const MANUAL_AGENT = '9a1e0000-0000-4000-8000-0000000000c2'
  let agentProject = ''

  async function withSource<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
    const before = process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
    if (on) process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    else delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
    try {
      return await fn()
    } finally {
      if (before === undefined) delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
      else process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = before
    }
  }

  const agentNeed = async () => {
    const d = (await detailGet(ev('platform', { ccId: unit.D }))) as UnitOpeningDetail
    const n = d.needs.find((x) => x.kind === 'project-over-budget' && x.projectId === agentProject)
    return n && n.kind === 'project-over-budget' ? n : null
  }

  beforeAll(async () => {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES ('UOAGENT', 'hUOAGENT', 'Project UOAGENT', 'internal', ${region.r1}::uuid, ${unit.D}::uuid) RETURNING id::text AS id`
    agentProject = row!.id
    await t.client`
      INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${agentProject}::uuid, ${who.pD}::uuid, tstzrange(${NOW.toISOString()}::timestamptz - interval '30 days', NULL), 'manager')`
    const [seed] = await t.client<{ id: string }[]>`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
    await t.client`
      INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${agentProject}::uuid, NULL, 50, tstzrange('2026-11-01T00:00:00Z'::timestamptz, NULL), 'baseline', ${seed!.id}::uuid)`
    // why(invariant): the project's only cost is one delivered Foundry agent day, so it is over its $50 budget only when agent cost counts.
    await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY_AGENT}::uuid, 'foundry', 'acct-uo', 'triage')`
    await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${FOUNDRY_AGENT}::uuid, '2026-11-10', 80, 'USD', 80, 'r')`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${FOUNDRY_AGENT}::uuid, ${agentProject}::uuid, '2026-11-01')`
    await t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, '2026-11-19', '2026-11-01')`
  })

  afterAll(async () => {
    await t.client`DELETE FROM agent_project_link`
    await t.client`DELETE FROM agent_cost_day`
    await t.client`DELETE FROM agent`
    await t.client`DELETE FROM agent_cost_read_status`
  })

  it('on: a project over its budget only through its agent counts as over, from the same total the alert reads', async () => {
    const n = await withSource(true, agentNeed)
    expect(n?.dollars).toBe(30)
    expect(n?.incomplete).toBeNull()
    expect(n?.line).toContain('Project UOAGENT is over its own project budget: $80 of $50')
  })

  it('off: the agent cost is not counted and the project raises no need', async () => {
    expect(await withSource(false, agentNeed)).toBeNull()
  })

  it('a linked manual agent makes the total a lower bound: the card and the notice say at least, never over', async () => {
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL_AGENT}::uuid, 'copilot-studio', 'Onboarding helper', ${region.r1}::uuid)`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${MANUAL_AGENT}::uuid, ${agentProject}::uuid, '2026-11-01')`
    try {
      const n = await withSource(true, agentNeed)
      expect(n?.line).not.toContain('is over its own project budget')
      expect(n?.line).toContain('at least $80 of its $50')
      expect(n?.incomplete).toContain('Onboarding helper: no per-agent figure')
      const r = await withSource(true, () => askPost(ev('platform', { method: 'POST', ccId: unit.D, body: { projectId: agentProject } })))
      expect(r).toEqual({ asked: 1, alreadyAsked: 0, noManager: false })
      const [item] = await t.client<{ line: string }[]>`
        SELECT body->>'line' AS line FROM inbox_item WHERE recipient_teammate_id = ${who.pD}::uuid AND category = 'sent-to-you' ORDER BY created_at DESC LIMIT 1`
      expect(item?.line).toContain('at least $80 of its $50 budget')
      expect(item?.line).not.toContain('over its budget')
    } finally {
      await t.client`DELETE FROM agent_project_link WHERE agent_id = ${MANUAL_AGENT}::uuid`
    }
  })
})

describe('why the unit moved, and the billable share', () => {
  const people: string[] = []
  let unitE = ''
  let billableProject = ''
  let internalProject = ''

  async function seedRow(person: number, day: string, usd: number, tokens: number, project: string | null) {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT ${day}::date, tm.id, tm.region_id, tm.org_unit_id, ${unitE}::uuid, ${project}::uuid, 'claude-code', 'claude-opus-4', 'otel', 'own-tag', ${usd}, ${tokens}, 1
        FROM teammate tm WHERE tm.id = ${people[person]}::uuid`
  }

  beforeAll(async () => {
    unitE = (
      await t.client<{ id: string }[]>`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${region.r1}::uuid, 'uo.E'::ltree, 'uoE', 'Unit E', 'bu', true) RETURNING id::text AS id`
    )[0]!.id
    for (let i = 0; i < 6; i++) {
      people.push(
        (
          await t.client<{ id: string }[]>`
            INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
            VALUES (${'oid-uo-e' + i}, ${'e' + i + '@uo.test'}, ${'Person e' + i}, 'developer', ${region.r1}::uuid, ${unitE}::uuid, true, ${NOW.toISOString()}::timestamptz)
            RETURNING id::text AS id`
        )[0]!.id,
      )
    }
    const mkProject = async (code: string, type: string) =>
      (
        await t.client<{ id: string }[]>`
          INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
          VALUES (${code}, ${'h' + code}, ${'Project ' + code}, ${type}, ${region.r1}::uuid, ${unitE}::uuid) RETURNING id::text AS id`
      )[0]!.id
    billableProject = await mkProject('UOEBILL', 'billable')
    internalProject = await mkProject('UOEINT', 'internal')
    // why(invariant): last month, first 19 days: 5 people, $10 and 1,000 tokens each, 2 of them on the billable project.
    for (let i = 0; i < 5; i++) await seedRow(i, '2026-10-05', 10, 1000, i < 2 ? billableProject : internalProject)
    // why(invariant): this month, first 19 days: 6 people, $30 and 2,000 tokens each, 3 of them on the billable project.
    for (let i = 0; i < 6; i++) await seedRow(i, '2026-11-05', 30, 2000, i < 3 ? billableProject : internalProject)
    // why(invariant): a filling day (today) is left out of both figures.
    await seedRow(0, '2026-11-20', 999, 999, billableProject)
    await t.client`
      INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'cache-reads-0235', 'done')
      ON CONFLICT (mount, key) DO UPDATE SET value = 'done'`
  })

  it('the detail splits the change into people, use and model mix, adding up to the change to the cent', async () => {
    const d = (await detailGet(ev('platform', { ccId: unitE }))) as UnitOpeningDetail
    const s = d.changes.split!
    expect(s).not.toBeNull()
    expect([s.peopleThen, s.peopleNow, s.thenUsd, s.nowUsd]).toEqual([5, 6, 50, 180])
    expect(s.parts.map((p) => p.usd)).toEqual([10, 60, 60])
    expect(Math.round(s.parts.reduce((a, p) => a + p.usd, 0) * 100)).toBe(Math.round((s.nowUsd - s.thenUsd) * 100))
    expect(s.totalUsd).toBe(130)
  })

  it('says nothing when a month has fewer than 5 people, or no token count', async () => {
    const d = (await detailGet(ev('platform', { ccId: unit.A }))) as UnitOpeningDetail
    expect(d.changes.split ?? null).toBeNull()
  })

  it('the head gives the billable share of all the unit spend, this month partial and the filling day left out', async () => {
    const h = (await headGet(ev('platform', { ccId: unitE }))) as UnitOpeningHead
    const b = h.billable!
    expect(b.months).toHaveLength(6)
    expect(b.months.at(-1)).toMatchObject({ month: '2026-11', billableUsd: 90, totalUsd: 180, share: 0.5, partial: true })
    expect(b.months.at(-2)).toMatchObject({ month: '2026-10', billableUsd: 20, totalUsd: 50, share: 0.4, partial: false })
    expect(b.months[0]).toMatchObject({ month: '2026-06', totalUsd: 0, share: null })
    expect(b.sentence).toContain('50%')
  })

  it('a unit with no billable project reads 0%, and a unit with no spend in a month has no figure for it', async () => {
    const h = (await headGet(ev('platform', { ccId: unit.A }))) as UnitOpeningHead
    expect(h.billable!.months.at(-1)).toMatchObject({ billableUsd: 0, share: 0 })
    expect(h.billable!.months[0]!.share).toBeNull()
  })

  it('Codex usage with no price flags its tool, the billable share and the tool changes, as Microsoft credits do', async () => {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, unpriced_tokens, unpriced_records, record_count)
      SELECT '2026-11-06'::date, tm.id, tm.region_id, tm.org_unit_id, ${unitE}::uuid, ${billableProject}::uuid, 'codex', 'otel', 'own-tag', 0, 500, 500, 1, 991
        FROM teammate tm WHERE tm.id = ${people[0]!}::uuid`
    try {
      const h = (await headGet(ev('platform', { ccId: unitE }))) as UnitOpeningHead
      expect(h.byTool.find((x) => x.tool === 'openai')).toMatchObject({ unpriced: true })
      expect(h.byTool.find((x) => x.tool === 'anthropic')).not.toHaveProperty('unpriced')
      expect(h.billable!.months.at(-1)).toMatchObject({ share: null, incomplete: true })
      const d = (await detailGet(ev('platform', { ccId: unitE }))) as UnitOpeningDetail
      expect(d.changes.incompleteNote).toBe('OpenAI Codex is not compared: no price for some usage in 2026-11.')
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE record_count = 991`
    }
  })
})

describe('why the unit moved: cache reads are not use (issue 1032)', () => {
  let unitF = ''
  const people: string[] = []
  async function seedRow(person: number, day: string, usd: number, tokens: number, cacheRead: number) {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, usage_provenance, basis, cost_usd, tokens, cache_read_tokens, record_count)
      SELECT ${day}::date, tm.id, tm.region_id, tm.org_unit_id, ${unitF}::uuid, NULL, 'claude-code', 'claude-opus-4', 'otel', 'own-tag', ${usd}, ${tokens}, ${cacheRead}, 1
        FROM teammate tm WHERE tm.id = ${people[person]}::uuid`
  }

  beforeAll(async () => {
    unitF = (
      await t.client<{ id: string }[]>`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${region.r1}::uuid, 'uo.F'::ltree, 'uoF', 'Unit F', 'bu', true) RETURNING id::text AS id`
    )[0]!.id
    for (let i = 0; i < 5; i++) {
      people.push(
        (
          await t.client<{ id: string }[]>`
            INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
            VALUES (${'oid-uo-f' + i}, ${'f' + i + '@uo.test'}, ${'Person f' + i}, 'developer', ${region.r1}::uuid, ${unitF}::uuid, true, ${NOW.toISOString()}::timestamptz)
            RETURNING id::text AS id`
        )[0]!.id,
      )
    }
    // why(invariant): the same 5 people and the same 1,000 tokens of real use each in both months; this month each also reads 19,000 tokens from the cache and costs $12 instead of $10.
    for (let i = 0; i < 5; i++) await seedRow(i, '2026-10-05', 10, 1000, 0)
    for (let i = 0; i < 5; i++) await seedRow(i, '2026-11-05', 12, 20000, 19000)
  })

  it('a month of heavy cache reads leaves use flat, and the price per token carries the change', async () => {
    const d = (await detailGet(ev('platform', { ccId: unitF }))) as UnitOpeningDetail
    const s = d.changes.split!
    expect(s).not.toBeNull()
    expect(s.totalUsd).toBe(10)
    expect(s.parts.map((p) => [p.key, p.label, p.usd])).toEqual([['people', 'People', 0], ['use', 'Use per person', 0], ['mix', 'Price per token', 10]])
    expect(s.parts[1]!.detail).toBe('About the same use per person')
    expect(s.parts[2]!.detail).toBe('$12,000.00 per million tokens, was $10,000.00. Moves with the models used and how much context is reused')
    expect(s.basis).toContain('cache reads')
  })

  it('says nothing until the cache-read repair reads done', async () => {
    for (const state of ['armed', 'rebuild', 'recompute:2026-11-20', null]) {
      if (state === null) await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'cache-reads-0235'`
      else await t.client`UPDATE kv_store SET value = ${state} WHERE mount = 'usage-rollup' AND key = 'cache-reads-0235'`
      const d = (await detailGet(ev('platform', { ccId: unitF }))) as UnitOpeningDetail
      expect(d.changes.split ?? null, String(state)).toBeNull()
    }
    await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'cache-reads-0235', 'done')`
  })
})

describe('the Budget switch', () => {
  it('answers 404 on every route while it is off', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    try {
      expect(await status(headGet(ev('platform', { ccId: unit.A })))).toBe(404)
      expect(await status(detailGet(ev('platform', { ccId: unit.A })))).toBe(404)
      expect(await status(backingGet(ev('platform')))).toBe(404)
      expect(await status(remindPost(ev('platform', { method: 'POST', ccId: unit.A })))).toBe(404)
      expect(await status(askPost(ev('platform', { method: 'POST', ccId: unit.A, body: { projectId: proj.over } })))).toBe(404)
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    }
  })
})
