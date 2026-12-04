// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import type { H3Event } from 'h3'
import { resolveServerClock } from '../../../shared/reports/clock'
import summaryGet from '../../../server/api/v1/ai-budget/summary.get'
import toolsGet from '../../../server/api/v1/ai-budget/tools.get'
import unitsGet from '../../../server/api/v1/ai-budget/units.get'
import exportGet from '../../../server/api/v1/ai-budget/export.get'
import { billedTotal } from '../../../server/billed/billed-unit-reader'
import { evaluateBudgetAlerts } from '../../../server/ai-budget/alert-facts'
import type { AiBudgetSummary, AiBudgetTools, AiBudgetUnits } from '../../../shared/ai-budget/types'

type Who = 'platform' | 'finance' | 'regionAdmin' | 'ownerA' | 'dev'

const NOW = new Date('2026-11-20T10:00:00Z')

let t: TestDb
const who = {} as Record<Who, string>
let regionId = ''
let unitA = ''
let unitB = ''
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10)

async function billed(d: string, grain: 'day' | 'month', tool: string, cls: string, unit: string | null, usd: number) {
  await t.client`
    INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd)
    VALUES (${d}::date, ${grain}, ${tool}, ${cls}, ${regionId}::uuid, ${unit}::uuid, ${usd})`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget,m365-copilot'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  const [r] = await t.db.insert(schema.region).values({ code: 'av-r', displayName: 'AV R' }).returning()
  regionId = r!.id
  const mkUnit = async (code: string) =>
    (
      await t.db
        .insert(schema.orgUnit)
        .values({ regionId, path: `av.${code}`, code, displayName: `Unit ${code}`, unitType: 'bu', isCostOwningUnit: true })
        .returning()
    )[0]!.id
  unitA = await mkUnit('avA')
  unitB = await mkUnit('avB')
  const mk = async (key: Who, role: string) => {
    who[key] = (
      await t.db
        .insert(schema.teammate)
        .values({ entraOid: `oid-av-${key}`, email: `av-${key}@x.test`, role, regionId, orgUnitId: unitA })
        .returning()
    )[0]!.id
  }
  await mk('platform', 'platform-admin')
  await mk('finance', 'developer')
  await mk('regionAdmin', 'admin')
  await mk('ownerA', 'developer')
  await mk('dev', 'developer')
  await t.client`INSERT INTO report_access_grant (teammate_id, permission) VALUES (${who.finance}::uuid, 'finance')`
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unitA}::uuid, ${who.ownerA}::uuid)`

  for (let n = 0; n < 323; n++) {
    const d = day(n)
    await billed(d, 'day', 'claude-code', 'metered', unitA, 50)
    await billed(d, 'day', 'claude-code', 'metered', unitB, 40)
    await billed(d, 'day', 'claude-code', 'metered', null, 10)
    if (n >= 262 && n <= 320) await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('anthropic', ${d}::date, ${NOW.toISOString()}::timestamptz)`
  }
  for (let m = 1; m <= 11; m++) {
    const d = `2026-${String(m).padStart(2, '0')}-01`
    await billed(d, 'month', 'copilot-usage', 'metered', unitA, 300)
    await billed(d, 'month', 'copilot-usage', 'metered', unitB, 200)
    await billed(d, 'month', 'copilot-usage', 'metered', null, 100)
  }
  const [seed] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  await t.client`
    INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
    SELECT 'company', NULL, NULL, 400000.0 / 12, tstzrange(m, m + interval '1 month'), 'baseline', ${seed!.id}::uuid
      FROM generate_series('2026-01-01T00:00:00Z'::timestamptz, '2026-12-01T00:00:00Z'::timestamptz, interval '1 month') AS m`
  await t.client`
    INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
    SELECT 'cou', ${unitA}::uuid, NULL, 1000, tstzrange(m, m + interval '1 month'), 'baseline', ${seed!.id}::uuid
      FROM generate_series('2026-01-01T00:00:00Z'::timestamptz, '2026-12-01T00:00:00Z'::timestamptz, interval '1 month') AS m`
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

const sess = (key: Who, role: string): Session =>
  ({ teammateId: who[key], email: `av-${key}@x.test`, displayName: key, role, regionId, orgPath: 'av.avA', issuedAt: new Date().toISOString() }) as Session

function ev(key: Who, role: string, query?: Record<string, string>): H3Event {
  const e = routeEvent({ method: 'GET', session: sess(key, role), query })
  e.context.serverClock = resolveServerClock(NOW)
  return e
}

const as = {
  platform: (q?: Record<string, string>) => ev('platform', 'platform-admin', q),
  finance: (q?: Record<string, string>) => ev('finance', 'developer', q),
  regionAdmin: (q?: Record<string, string>) => ev('regionAdmin', 'admin', q),
  ownerA: (q?: Record<string, string>) => ev('ownerA', 'developer', q),
  dev: (q?: Record<string, string>) => ev('dev', 'developer', q),
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

describe('screens say only what is true (issue 849)', () => {
  it('the Claude unsettled days are the open-month days: billed months before the coverage records began are not counted', async () => {
    const r = (await summaryGet(as.platform({ year: '2026' }))) as AiBudgetSummary
    const claude = r.unsettled_days.find((u) => u.tool === 'anthropic')!
    expect(claude.days).toEqual(['2026-11-18', '2026-11-19'])
  })

  it('a tool with no bill for the year is named as missing, shown as no bill, and left out of the company figures', async () => {
    try {
    await t.client`DELETE FROM billed_unit_daily WHERE tool = 'copilot-usage'`
    const [ghSeed] = await t.client<{ id: string }[]>`
      INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
    await t.client`
      INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
      SELECT 'company', NULL, 'github', 10000, tstzrange(m, m + interval '1 month'), 'baseline', ${ghSeed!.id}::uuid
        FROM generate_series('2026-01-01T00:00:00Z'::timestamptz, '2026-12-01T00:00:00Z'::timestamptz, interval '1 month') AS m`
    await t.client`
      INSERT INTO reconciliation_record
        (provider, enterprise_ref, period_date, category, scope, teammate_id, region_id,
         actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status)
      VALUES
        ('github','ent-849','2026-11-10','copilot_interactive','org',NULL,${regionId}::uuid, 70,0,70,'billed','no_install','applied'),
        ('github','ent-849','2026-11-11','copilot_coding_agent','org',NULL,${regionId}::uuid, 30,0,30,'billed','no_install','applied')`
      const r = (await summaryGet(as.platform({ year: '2026' }))) as AiBudgetSummary
      expect(r.incomplete).toContain('GitHub Copilot: no bill received for 2026')
      const gh = r.tools.find((x) => x.tool === 'github')!
      expect(gh).toMatchObject({ no_bill: true, status: 'incomplete', forecast_year_usd: null })
      expect(r.tools.find((x) => x.tool === 'anthropic')!.no_bill).toBe(false)
      expect(r.forecast.included).not.toContain('github')
      expect(r.forecast.excluded.map((e) => e.tool)).toContain('github')

      const tools = (await toolsGet(as.platform({ year: '2026' }))) as AiBudgetTools
      expect(tools.panels.find((p) => p.tool === 'github')!.no_bill).toBe(true)
      expect(tools.footer.left_out).toEqual(['GitHub Copilot'])
      const ghPanel = tools.panels.find((p) => p.tool === 'github')!
      expect(ghPanel.month.spent_usd).toBeNull()
      expect(ghPanel.chart.every((c) => c.spent_usd === null)).toBe(true)
      expect(r.months.every((m) => m.github_usd === null)).toBe(true)
      expect(r.chart.days.every((d) => d.github === 0)).toBe(true)
      expect(r.chart.notes.join(' ')).toContain('GitHub Copilot: no bill received for 2026')
    } finally {
      await t.client`DELETE FROM reconciliation_record WHERE enterprise_ref = 'ent-849'`
      await t.client`DELETE FROM allocation WHERE scope_type = 'company' AND tool = 'github'`
      for (let m = 1; m <= 11; m++) {
        const d = `2026-${String(m).padStart(2, '0')}-01`
        await billed(d, 'month', 'copilot-usage', 'metered', unitA, 300)
        await billed(d, 'month', 'copilot-usage', 'metered', unitB, 200)
        await billed(d, 'month', 'copilot-usage', 'metered', null, 100)
      }
    }
    const back = (await summaryGet(as.platform({ year: '2026' }))) as AiBudgetSummary
    expect(back.tools.find((x) => x.tool === 'github')!.no_bill).toBe(false)
    expect(back.incomplete.join(' ')).not.toContain('no bill received')
  })
})

describe('role gates', () => {
  it('summary and tools: platform admin and a finance grant read; owner, region admin and developer get 403', async () => {
    for (const h of [summaryGet, toolsGet]) {
      expect(await status(h(as.platform({ year: '2026' })))).toBe(200)
      expect(await status(h(as.finance({ year: '2026' })))).toBe(200)
      expect(await status(h(as.ownerA({ year: '2026' })))).toBe(403)
      expect(await status(h(as.regionAdmin({ year: '2026' })))).toBe(403)
      expect(await status(h(as.dev({ year: '2026' })))).toBe(403)
    }
  })

  it('the named unused-seat list is for platform admins; a finance reader gets the counts without names', async () => {
    const githubPanel = (r: AiBudgetTools) => r.panels.find((p) => p.tool === 'github') as { unused_list: unknown; seats: unknown }
    const admin = githubPanel((await toolsGet(as.platform({ year: '2026' }))) as AiBudgetTools)
    const finance = githubPanel((await toolsGet(as.finance({ year: '2026' }))) as AiBudgetTools)
    expect(admin.unused_list).not.toBeNull()
    expect(finance.unused_list).toBeNull()
    expect(finance.seats).toBeTruthy()
  })

  it('units: the owner reads, a region admin without a unit and a developer get 403', async () => {
    expect(await status(unitsGet(as.platform({ year: '2026' })))).toBe(200)
    expect(await status(unitsGet(as.finance({ year: '2026' })))).toBe(200)
    expect(await status(unitsGet(as.ownerA({ year: '2026' })))).toBe(200)
    expect(await status(unitsGet(as.regionAdmin({ year: '2026' })))).toBe(403)
    expect(await status(unitsGet(as.dev({ year: '2026' })))).toBe(403)
  })

  it('the owner of a retired unit gets 403, the same as the tab hides it from them', async () => {
    await t.client`UPDATE org_unit SET retired_at = now() WHERE id = ${unitA}::uuid`
    try {
      expect(await status(unitsGet(as.ownerA({ year: '2026' })))).toBe(403)
      expect(await status(exportGet(as.ownerA({ report: 'units', year: '2026' })))).toBe(403)
    } finally {
      await t.client`UPDATE org_unit SET retired_at = NULL WHERE id = ${unitA}::uuid`
    }
  })

  it('an owner asking for a unit they do not own gets 404, and a bad query is 400', async () => {
    expect(await status(unitsGet(as.ownerA({ year: '2026', unit: unitB })))).toBe(404)
    expect(await status(unitsGet(as.platform({ year: 'abc' })))).toBe(400)
    expect(await status(unitsGet(as.platform({ view: 'nope' })))).toBe(400)
  })

  it('a bad query names the failing field in the problem detail, and a bad people_cursor is a 400, not a database error', async () => {
    const err = await unitsGet(as.platform({ year: 'abc' })).then(
      () => null,
      (e: { statusCode?: number; data?: { detail?: string } }) => e,
    )
    expect(err?.statusCode).toBe(400)
    expect(err?.data?.detail).toContain('year')
    for (const bad of ['bad|bad', '1.5', `1.5|${who.dev}|x`, `abc|${who.dev}`]) {
      expect(await status(unitsGet(as.platform({ unit: unitA, people_cursor: bad })))).toBe(400)
    }
  })

  it('the export has the same gates: the summary csv is not for an owner, the units csv is', async () => {
    expect(await status(exportGet(as.ownerA({ report: 'summary', year: '2026' })))).toBe(403)
    expect(await status(exportGet(as.regionAdmin({ report: 'units', year: '2026' })))).toBe(403)
    expect(await status(exportGet(as.finance({ report: 'summary', year: '2026' })))).toBe(200)
    expect(await status(exportGet(as.ownerA({ report: 'units', year: '2026' })))).toBe(200)
  })
})

describe('summary (s1)', () => {
  it('spent by tool adds up to the company billed total for the year', async () => {
    const s = (await summaryGet(as.platform({ year: '2026' }))) as AiBudgetSummary
    const total = await billedTotal(t.db as never, { from: '2026-01-01', to: '2027-01-01' }, null)
    expect(s.spent.billed_usd).toBeCloseTo(total.billedUsd, 2)
    expect(s.spent.by_tool.filter((x) => !x.estimated).reduce((a, x) => a + x.usd, 0)).toBeCloseTo(total.billedUsd, 2)
    expect(s.lens).toBe('billed')
    expect(s.budget.year_usd).toBeCloseTo(400000, 1)
  })

  it('keeps Microsoft out of the billed figure and reports the state of the inputs', async () => {
    const s = (await summaryGet(as.platform({ year: '2026' }))) as AiBudgetSummary
    expect(s.spent.microsoft_estimated_usd === null || s.spent.includes_estimate).toBe(true)
    expect(s.months).toHaveLength(12)
    expect(s.kind_of_work.lens).toBe('usage')
    expect(s.forecast.included).toContain('anthropic')
    expect(s.forecast.excluded.map((x) => x.tool)).toContain('github')
    const forecastSpent = s.spent.by_tool.filter((x) => s.forecast.included.includes(x.tool)).reduce((a, x) => a + x.usd, 0)
    expect(s.forecast.year_usd).toBeGreaterThan(forecastSpent)
    const includedForecasts = s.tools.filter((x) => s.forecast.included.includes(x.tool)).reduce((a, x) => a + (x.forecast_year_usd ?? 0), 0)
    expect(s.forecast.year_usd).toBeCloseTo(includedForecasts, 2)
    expect(s.forecast.excluded.map((x) => x.tool).sort()).toEqual(s.tools.map((x) => x.tool).filter((k) => !s.forecast.included.includes(k)).sort())
  })

  it('a year with no budget says so, and a year with no history gives no forecast', async () => {
    const s = (await summaryGet(as.platform({ year: '2030' }))) as AiBudgetSummary
    expect(s.budget.set).toBe(false)
    expect(s.company_status.status).toBe('no-budget')
    expect(s.forecast.year_usd).toBeNull()
    expect(s.tools.every((x) => x.forecast_year_usd === null)).toBe(true)
  })

  it('echoes the deep-link selection', async () => {
    const s = (await summaryGet(as.platform({ year: '2026', view: 'overview', tool: 'github' }))) as AiBudgetSummary
    expect(s.selected_tool).toBe('github')
    const tools = (await toolsGet(as.platform({ year: '2026', view: 'by-tool', tool: 'anthropic' }))) as AiBudgetTools
    expect(tools.selected_tool).toBe('anthropic')
    expect(tools.view).toBe('by-tool')
  })
})

describe('units (s3)', () => {
  it('per tool, units plus the unallocated line equal the tool total', async () => {
    const u = (await unitsGet(as.platform({ year: '2026' }))) as AiBudgetUnits
    for (const r of u.reconciliation ?? []) {
      if (r.total_usd === null) continue
      expect(r.units_usd + r.unallocated_usd, r.tool).toBeCloseTo(r.total_usd, 2)
    }
    const anthropic = u.reconciliation?.find((r) => r.tool === 'anthropic')
    expect(anthropic?.unallocated_usd).toBeCloseTo(3230, 2)
    expect(anthropic?.total_usd).toBeCloseTo(32300, 2)
    const total = await billedTotal(t.db as never, { from: '2026-01-01', to: '2027-01-01' }, null)
    const billedSum = (u.reconciliation ?? []).filter((r) => r.tool !== 'microsoft').reduce((a, r) => a + (r.total_usd ?? 0), 0)
    expect(billedSum).toBeCloseTo(total.billedUsd, 2)
  })

  it('status only for a unit with its own budget; the other shows nothing invented', async () => {
    const u = (await unitsGet(as.platform({ year: '2026' }))) as AiBudgetUnits
    const a = u.units.find((x) => x.unit_id === unitA)!
    const b = u.units.find((x) => x.unit_id === unitB)!
    expect(a.own_budget_usd).toBe(12000)
    expect(a.status).not.toBe('no-budget')
    expect(b.own_budget_usd).toBeNull()
    expect(b.status).toBe('no-budget')
  })

  it('a unit owner sees only their unit: no unallocated lines, no company totals', async () => {
    const u = (await unitsGet(as.ownerA({ year: '2026' }))) as AiBudgetUnits
    expect(u.clamped_to_owned_units).toBe(true)
    expect(u.units.map((x) => x.unit_id)).toEqual([unitA])
    expect(u.unallocated).toBeNull()
    expect(u.reconciliation).toBeNull()
    expect(u.totals).toBeNull()
    expect(JSON.stringify(u)).not.toContain(unitB)
  })

  it('an owner gets no month forecast (company ratios would leak) and is told why; a platform admin is not', async () => {
    const owner = (await unitsGet(as.ownerA({ year: '2026', month: '2026-11' }))) as AiBudgetUnits
    expect(owner.units.every((x) => x.month_forecast_usd === null)).toBe(true)
    expect(owner.forecast_note).toContain('not shown')
    expect(owner.units.find((x) => x.unit_id === unitA)?.status).not.toBe('on-track')
    const all = (await unitsGet(as.platform({ year: '2026', month: '2026-11' }))) as AiBudgetUnits
    expect(all.forecast_note).toBeNull()
  })

  it('the units csv is clamped the same way', async () => {
    const owner = String(await exportGet(as.ownerA({ report: 'units', year: '2026' })))
    expect(owner).toContain('avA')
    expect(owner).not.toContain('avB')
    expect(owner).not.toContain('Unallocated')
    const all = String(await exportGet(as.platform({ report: 'units', year: '2026' })))
    expect(all).toContain('avB')
    expect(all).toContain('Unallocated')
  })

  it('opening a unit audits the people list and returns at most the page asked for', async () => {
    const u = (await unitsGet(as.platform({ year: '2026', unit: unitA, people_limit: '5' } as never))) as AiBudgetUnits
    expect(u.selected_unit?.unit_id).toBe(unitA)
    expect(u.selected_unit?.people.rows.length).toBeLessThanOrEqual(5)
    const rows = await t.client`SELECT payload FROM audit_event WHERE event_type = 'ai-budget-unit-people-viewed' AND subject_id = ${unitA}`
    expect(rows.length).toBeGreaterThan(0)
    expect(JSON.stringify(rows[0]!.payload)).not.toMatch(/@x\.test/)
  })
})

describe('the switch', () => {
  it('off, every route is 404 and nothing is computed', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    try {
      for (const h of [summaryGet, toolsGet, unitsGet, exportGet]) expect(await status(h(as.platform({ year: '2026' })))).toBe(404)
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    }
  })
})

describe('alert evaluation after the rollup (issue 683)', () => {
  const open = async () =>
    Number(
      [...(await t.db.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM alert_condition WHERE kind LIKE 'ai-budget-%' AND cleared_at IS NULL`))][0]!.n,
    )

  it('a run over budget raises, and a later run with improved figures clears', async () => {
    await t.client`UPDATE allocation SET budget_usd = 1 WHERE scope_type = 'company'`
    const first = await evaluateBudgetAlerts(t.db as never, NOW)
    expect(first?.switchedOff).toBe(false)
    expect(first?.raised).toBeGreaterThan(0)
    expect(await open()).toBeGreaterThan(0)

    await t.client`UPDATE allocation SET budget_usd = 100000000 WHERE scope_type IN ('company', 'cou')`
    const later = await evaluateBudgetAlerts(t.db as never, NOW)
    expect(later?.cleared).toBeGreaterThan(0)
    expect(await open()).toBe(0)
  })

  it('a failure in the evaluation is swallowed: the rollup is never failed', async () => {
    await t.client`ALTER TABLE billed_unit_daily RENAME TO billed_unit_daily_x`
    try {
      await expect(evaluateBudgetAlerts(t.db as never, NOW)).resolves.toBeNull()
    } finally {
      await t.client`ALTER TABLE billed_unit_daily_x RENAME TO billed_unit_daily`
    }
  })

  it('does nothing while the switch is off', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    try {
      await expect(evaluateBudgetAlerts(t.db as never, NOW)).resolves.toBeNull()
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    }
  })
})
