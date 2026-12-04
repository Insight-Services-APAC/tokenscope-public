// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import budgetsGet from '../../../server/api/v1/ai-budget/budgets.get'
import budgetsPut from '../../../server/api/v1/ai-budget/budgets.put'
import { splitYearEvenly } from '../../../shared/schemas/ai-budget'

let t: TestDb
const ids: Record<string, string> = {}
let regionId: string
const unit: Record<'a' | 'b', string> = { a: '', b: '' }
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget,m365-copilot'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  const [r] = await t.db.insert(schema.region).values({ code: 'ab-r', displayName: 'AB R' }).returning()
  regionId = r!.id
  for (const k of ['a', 'b'] as const) {
    const [o] = await t.db
      .insert(schema.orgUnit)
      .values({ regionId, path: `ab${k}.svc`, code: `ab${k}-svc`, displayName: `Unit ${k.toUpperCase()}`, unitType: 'bu', isCostOwningUnit: true })
      .returning()
    unit[k] = o!.id
  }
  const mk = async (key: string, role: string) => {
    const [row] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-ab-${key}`, email: `ab-${key}@x.test`, role, regionId, orgUnitId: unit.a })
      .returning()
    ids[key] = row!.id
  }
  await mk('platform', 'platform-admin')
  await mk('admin', 'admin')
  await mk('ownerA', 'developer')
  await mk('dev', 'developer')
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.a}::uuid, ${ids.ownerA!}::uuid)`
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

const sess = (key: string, role: string): Session =>
  ({ teammateId: ids[key], email: `ab-${key}@x.test`, displayName: key, role, regionId, orgPath: 'aba.svc', issuedAt: new Date().toISOString() }) as Session

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

const put = (key: string, role: string, body: unknown) => budgetsPut(routeEvent({ method: 'PUT', session: sess(key, role), body }))
const get = (key: string, role: string, query?: Record<string, string>) =>
  budgetsGet(routeEvent({ method: 'GET', session: sess(key, role), query }))

async function seedAuditId(): Promise<string> {
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  return row!.id
}

async function rawInsert(scopeType: string, scopeId: string | null, tool: string | null, effective: string, kind = 'baseline') {
  const auditId = await seedAuditId()
  await t.client`
    INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES (${scopeType}, ${scopeId}::uuid, ${tool}, 100, ${effective}::tstzrange, ${kind}, ${auditId}::uuid)`
}

async function pgCode(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p
    return undefined
  } catch (e) {
    return (e as { code?: string }).code
  }
}

const JAN = '[2031-01-01T00:00:00Z,2031-02-01T00:00:00Z)'

describe('allocation constraints (migration 0207)', () => {
  it('refuses a second overlapping company all-tools row with 23P01', async () => {
    await rawInsert('company', null, null, JAN)
    expect(await pgCode(rawInsert('company', null, null, JAN))).toBe('23P01')
  })

  it('lets a different tool, and a top-up, share the month', async () => {
    expect(await pgCode(rawInsert('company', null, 'anthropic', JAN))).toBeUndefined()
    expect(await pgCode(rawInsert('company', null, 'anthropic', JAN))).toBe('23P01')
    expect(await pgCode(rawInsert('company', null, null, JAN, 'top-up'))).toBeUndefined()
  })

  it('refuses a company row that carries a scope id, and a unit row without one', async () => {
    expect(await pgCode(rawInsert('company', unit.a, null, '[2031-02-01T00:00:00Z,2031-03-01T00:00:00Z)'))).toBe('23514')
    expect(await pgCode(rawInsert('cou', null, null, '[2031-02-01T00:00:00Z,2031-03-01T00:00:00Z)'))).toBe('23514')
  })

  it('has an owner-only write policy on unit rows with no admin literal', async () => {
    const rows = await t.client`SELECT qual, with_check FROM pg_policies WHERE tablename = 'allocation' AND policyname = 'allocation_cou_owner_budget'`
    expect(rows.length).toBe(1)
    const text = `${rows[0]!.qual} ${rows[0]!.with_check}`
    expect(text).toMatch(/cou_owner/)
    expect(text).not.toMatch(/'admin'/)
  })

  it('refuses a tool on a unit row', async () => {
    expect(await pgCode(rawInsert('cou', unit.a, 'anthropic', '[2031-02-01T00:00:00Z,2031-03-01T00:00:00Z)'))).toBe('23514')
  })

  it('refuses company and unit rows that are not a whole UTC month', async () => {
    for (const range of [
      '[2031-03-01T00:00:00Z,2031-03-15T00:00:00Z)',
      '[2031-03-02T00:00:00Z,2031-04-02T00:00:00Z)',
      '[2031-03-01T00:00:00Z,2031-05-01T00:00:00Z)',
      '[2031-03-01T00:00:00Z,2031-04-01T00:00:00Z]',
      '[2031-03-01T00:00:00Z,)',
      '[2031-03-01T01:00:00Z,2031-04-01T01:00:00Z)',
    ]) {
      expect(await pgCode(rawInsert('company', null, null, range)), range).toBe('23514')
      expect(await pgCode(rawInsert('cou', unit.a, null, range)), range).toBe('23514')
    }
    expect(await pgCode(rawInsert('cou', unit.a, null, '[2031-12-01T00:00:00Z,2032-01-01T00:00:00Z)'))).toBeUndefined()
  })

  it('leaves project rows unchanged: any range, one scope id', async () => {
    const [p] = await t.db.insert(schema.project).values({ code: 'AB-P', codeHash: 'h-ab-p', displayName: 'AB', type: 'billable', regionId, costOwningUnitId: unit.a }).returning()
    expect(await pgCode(rawInsert('project', p!.id, null, '[2031-03-02T00:00:00Z,2031-03-09T00:00:00Z)'))).toBeUndefined()
    expect(await pgCode(rawInsert('project', null, null, '[2031-03-02T00:00:00Z,2031-03-09T00:00:00Z)'))).toBe('23514')
  })
})

describe('PUT /api/v1/ai-budget/budgets', () => {
  it('writes twelve month rows that add back to the year, remainder on December', async () => {
    const out = (await put('platform', 'platform-admin', { level: 'company', year: 2040, split: { mode: 'even', year_usd: '1000.01' } })) as { months: string[]; total: string }
    expect(out.total).toBe('1000.01')
    const rows = await t.client`SELECT budget_usd::text AS b, lower(effective) AS lo FROM allocation WHERE scope_type = 'company' AND tool IS NULL AND effective <@ '[2040-01-01Z,2041-01-01Z)'::tstzrange ORDER BY lo`
    expect(rows.length).toBe(12)
    expect(rows[0]!.b).toBe('83.33')
    expect(rows[11]!.b).toBe('83.38')
    const sum = await t.client`SELECT SUM(budget_usd)::text AS s FROM allocation WHERE scope_type = 'company' AND tool IS NULL AND effective <@ '[2040-01-01Z,2041-01-01Z)'::tstzrange`
    expect(sum[0]!.s).toBe('1000.01')
  })

  it('splits the year evenly with no negative month for tiny amounts', () => {
    const m = splitYearEvenly('0.06')
    expect(m.reduce((n, x) => n + Math.round(Number(x) * 100), 0)).toBe(6)
    expect(m.every((x) => Number(x) >= 0)).toBe(true)
  })

  it('replaces the year in one go and keeps other years and other levels', async () => {
    await put('platform', 'platform-admin', { level: 'company', year: 2041, split: { mode: 'even', year_usd: '1200' } })
    await put('platform', 'platform-admin', { level: 'tool', tool: 'anthropic', year: 2041, split: { mode: 'even', year_usd: '600' } })
    const again = (await put('platform', 'platform-admin', {
      level: 'company',
      year: 2041,
      split: { mode: 'months', months_usd: ['10', '20', null, null, null, null, null, null, null, null, null, '5.50'] },
    })) as { replaced: number; total: string }
    expect(again.replaced).toBe(12)
    expect(again.total).toBe('35.50')
    const company = await t.client`SELECT count(*)::int AS n FROM allocation WHERE scope_type='company' AND tool IS NULL AND effective <@ '[2041-01-01Z,2042-01-01Z)'::tstzrange`
    const tool = await t.client`SELECT count(*)::int AS n FROM allocation WHERE scope_type='company' AND tool='anthropic' AND effective <@ '[2041-01-01Z,2042-01-01Z)'::tstzrange`
    expect(company[0]!.n).toBe(3)
    expect(tool[0]!.n).toBe(12)
  })

  it('does not require the levels to add up (company below its tools)', async () => {
    expect(await status(put('platform', 'platform-admin', { level: 'tool', tool: 'github', year: 2041, split: { mode: 'even', year_usd: '99999' } }))).toBe(200)
  })

  it('writes the audit event with who, level, year and amounts', async () => {
    const rows = await t.client`SELECT actor_teammate_id::text AS actor, payload FROM audit_event WHERE event_type = 'ai-budget-year-set' AND payload->>'year' = '2040'`
    expect(rows.length).toBe(1)
    expect(rows[0]!.actor).toBe(ids.platform)
    const p = rows[0]!.payload as { level: string; total_usd: string; months_usd: string[] }
    expect(p.level).toBe('company')
    expect(p.total_usd).toBe('1000.01')
    expect(p.months_usd.length).toBe(12)
    const linked = await t.client`SELECT count(*)::int AS n FROM allocation a JOIN audit_event e ON e.id = a.audit_event_id WHERE e.event_type = 'ai-budget-year-set' AND a.effective <@ '[2040-01-01Z,2041-01-01Z)'::tstzrange`
    expect(linked[0]!.n).toBe(12)
  })

  it('gates company and tool budgets to a platform admin', async () => {
    const body = { level: 'company', year: 2042, split: { mode: 'even', year_usd: '12' } }
    expect(await status(put('admin', 'admin', body))).toBe(403)
    expect(await status(put('ownerA', 'developer', body))).toBe(403)
    expect(await status(put('dev', 'developer', body))).toBe(403)
    expect(await status(put('ownerA', 'developer', { ...body, level: 'tool', tool: 'anthropic' }))).toBe(403)
  })

  it('lets a unit owner set their own unit and refuses another unit with 403', async () => {
    const mine = { level: 'unit', unit_id: unit.a, year: 2042, split: { mode: 'even', year_usd: '240' } }
    expect(await status(put('ownerA', 'developer', mine))).toBe(200)
    const rows = await t.client`SELECT count(*)::int AS n FROM allocation WHERE scope_type='cou' AND scope_id = ${unit.a}::uuid AND effective <@ '[2042-01-01Z,2043-01-01Z)'::tstzrange`
    expect(rows[0]!.n).toBe(12)
    expect(await status(put('ownerA', 'developer', { ...mine, unit_id: unit.b }))).toBe(403)
    expect(await status(put('dev', 'developer', mine))).toBe(403)
    expect(await status(put('platform', 'platform-admin', { ...mine, unit_id: unit.b }))).toBe(200)
  })

  it('refuses a per-developer cap on unit and company budgets', async () => {
    const withTeammate = { level: 'unit', unit_id: unit.a, teammate_id: ids.dev, year: 2043, split: { mode: 'even', year_usd: '12' } }
    expect(await status(put('platform', 'platform-admin', withTeammate))).toBeGreaterThanOrEqual(400)
    expect(await status(put('platform', 'platform-admin', { ...withTeammate, level: 'company', unit_id: undefined }))).toBeGreaterThanOrEqual(400)
    const capped = await t.client`SELECT count(*)::int AS n FROM allocation WHERE teammate_id IS NOT NULL AND scope_type IN ('company','cou')`
    expect(capped[0]!.n).toBe(0)
  })

  it('refuses a bad year, a bad amount, an unknown unit and an unknown tool', async () => {
    const ok = { split: { mode: 'even', year_usd: '12' } }
    expect(await status(put('platform', 'platform-admin', { level: 'company', year: 1999, ...ok }))).toBeGreaterThanOrEqual(400)
    expect(await status(put('platform', 'platform-admin', { level: 'company', year: 2043, split: { mode: 'even', year_usd: '-5' } }))).toBeGreaterThanOrEqual(400)
    expect(await status(put('platform', 'platform-admin', { level: 'company', year: 2043, split: { mode: 'months', months_usd: ['1'] } }))).toBeGreaterThanOrEqual(400)
    expect(await status(put('platform', 'platform-admin', { level: 'unit', unit_id: randomUUID(), year: 2043, ...ok }))).toBe(404)
    expect(await status(put('platform', 'platform-admin', { level: 'tool', tool: 'bogus', year: 2043, ...ok }))).toBeGreaterThanOrEqual(400)
  })

  it('offers the Microsoft tool only while the m365-copilot switch is on', async () => {
    const body = { level: 'tool', tool: 'microsoft', year: 2043, split: { mode: 'even', year_usd: '12' } }
    expect(await status(put('platform', 'platform-admin', body))).toBe(404)
    await t.client`UPDATE preview_feature_setting SET m365_copilot = true WHERE key = 'policy'`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000b0d9e', 'Fixture')`
    expect(await status(put('platform', 'platform-admin', body))).toBe(200)
    await t.client`DELETE FROM m365_tenant WHERE tenant_id = '9a1e0000-0000-4000-8000-0000000b0d9e'`
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false WHERE key = 'policy'`
  })

  it('maps a concurrent overlap to 409', async () => {
    await t.client`
      CREATE OR REPLACE FUNCTION ab_force_overlap() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.scope_type = 'company' AND NEW.tool = 'github' AND lower(NEW.effective) = '2044-02-01Z'::timestamptz AND pg_trigger_depth() = 1 THEN
          INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
          VALUES ('company', NULL, 'github', 1, '[2044-02-01Z,2044-03-01Z)', 'baseline', NEW.audit_event_id);
        END IF;
        RETURN NEW;
      END $$`
    await t.client`CREATE TRIGGER ab_force_overlap BEFORE INSERT ON allocation FOR EACH ROW EXECUTE FUNCTION ab_force_overlap()`
    const code = await status(put('platform', 'platform-admin', { level: 'tool', tool: 'github', year: 2044, split: { mode: 'even', year_usd: '120' } }))
    await t.client`DROP TRIGGER ab_force_overlap ON allocation`
    expect(code).toBe(409)
  })

  it('is refused while the ai-budget switch is off', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    const body = { level: 'company', year: 2045, split: { mode: 'even', year_usd: '12' } }
    expect(await status(put('platform', 'platform-admin', body))).toBe(404)
    expect(await status(get('platform', 'platform-admin'))).toBe(404)
    const rows = await t.client`SELECT count(*)::int AS n FROM allocation WHERE scope_type='company' AND effective <@ '[2045-01-01Z,2046-01-01Z)'::tstzrange`
    expect(rows[0]!.n).toBe(0)
    await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
  })
})

describe('GET /api/v1/ai-budget/budgets', () => {
  it('shows a platform admin the company, each tool and every unit, with the server year as default', async () => {
    const out = (await get('platform', 'platform-admin', { year: '2041' })) as {
      year: number
      default_year: number
      can_set_company: boolean
      company: { total: string }
      tools: { key: string; total: string }[]
      units: { id: string }[]
    }
    expect(out.year).toBe(2041)
    expect(out.default_year).toBe(new Date().getUTCFullYear())
    expect(out.can_set_company).toBe(true)
    expect(out.company.total).toBe('35.50')
    expect(out.tools.map((x) => x.key)).toEqual(['anthropic', 'github'])
    expect(out.tools.find((x) => x.key === 'anthropic')!.total).toBe('600.00')
    expect(out.units.map((u) => u.id).sort()).toEqual([unit.a, unit.b].sort())
    const dflt = (await get('platform', 'platform-admin')) as { year: number }
    expect(dflt.year).toBe(new Date().getUTCFullYear())
  })

  it('shows a unit owner only their unit and no company or tool figures', async () => {
    const out = (await get('ownerA', 'developer', { year: '2042' })) as {
      can_set_company: boolean
      company: unknown
      tools: unknown[]
      units: { id: string; total: string }[]
    }
    expect(out.can_set_company).toBe(false)
    expect(out.company).toBeNull()
    expect(out.tools).toEqual([])
    expect(out.units.map((u) => u.id)).toEqual([unit.a])
    expect(out.units[0]!.total).toBe('240.00')
  })

  it('refuses someone who is neither a platform admin nor a unit owner', async () => {
    expect(await status(get('dev', 'developer'))).toBe(403)
    expect(await status(get('admin', 'admin'))).toBe(403)
  })
})
