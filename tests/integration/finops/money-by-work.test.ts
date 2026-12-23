// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as schema from '../../../drizzle/schema'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'
import { leverWindow } from '../../../server/finops/snapshot'
import { spendDaily } from '../../../server/usage/spend'
import { wholeCompanyUsage } from '../../../server/reporting/engine/scope'
import handler from '../../../server/api/v1/finops/money-by-work.get'
import type { MoneyByWorkBody } from '../../../shared/finops/work-kinds'

let t: TestDb
const region = { a: '', b: '' }
const unit = { a: '', b: '' }
const people: { id: string; r: 'a' | 'b' }[] = []
const day = resolveServerClock(new Date()).settledThrough
const D = { split: shiftUtcDay(day, -3), app: shiftUtcDay(day, -4), stale: shiftUtcDay(day, -5), first: leverWindow(day).firstDay }

const session = (n: number): Session =>
  ({ teammateId: people[n]!.id, email: `p${n}@mw.test`, displayName: `P${n}`, role: 'developer', regionId: region.a, orgPath: 'a', issuedAt: new Date().toISOString() }) as unknown as Session
const HOLDER = 0
const NO_GRANT = 1
const get = async (query: Record<string, string> = {}, n = HOLDER) =>
  (await (handler as unknown as (e: unknown) => Promise<unknown>)(routeEvent({ method: 'GET', session: session(n), query }))) as MoneyByWorkBody
const rowsOf = (b: MoneyByWorkBody) => Object.fromEntries(b.rows.map((r) => [r.key, [Math.round(r.usd * 100) / 100, r.people]]))

async function money(n: number, on: string, tool: string, surface: string, usd: string) {
  const p = people[n]!
  await t.db.insert(schema.unaccountedUsage).values({ teammateId: p.id, regionId: region[p.r], orgUnitId: unit[p.r], day: on, tool, surface, costUsd: usd, tokens: 0n })
}
async function recon(n: number, on: string, category: string, usd: string, surfaces: string[] | null = null) {
  const p = people[n]!
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId: p.id, provider: 'github', enterpriseRef: 'ent-mw', licenseOrg: 'org-mw', periodDate: on, category, scope: 'teammate',
    regionId: region[p.r], orgUnitId: unit[p.r], actualQty: '1', actualUnitType: 'ai-credits', actualUsd: usd, otelAttributedUsd: '0', deltaUsd: usd,
    spendClass: 'indicative', indicativeReason: 'copilot-pre-billing', disposition: 'untagged', status: 'proposed', surfaces,
    raw: surfaces ? [{ record: { used_cli: true, used_copilot_code_review_active: true } }] : null,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  for (const k of ['a', 'b'] as const) {
    region[k] = (await t.db.insert(schema.region).values({ code: `mw${k}`, displayName: `Region ${k}` }).returning())[0]!.id
    unit[k] = (await t.db.insert(schema.orgUnit).values({ regionId: region[k], path: k, code: k, displayName: k, unitType: 'bu', isCostOwningUnit: true }).returning())[0]!.id
  }
  for (let n = 0; n < 7; n++) {
    const r = n < 6 ? 'a' : 'b'
    const [p] = await t.db.insert(schema.teammate).values({ id: `9a1e0000-0000-4000-8000-0000000e000${n}`, entraOid: `oid-mw-${n}`, email: `p${n}@mw.test`, regionId: region[r], orgUnitId: unit[r] }).returning()
    people.push({ id: p!.id, r })
  }
  await grantReportAccess(t.client, people[HOLDER]!.id, 'finops')
  for (let n = 0; n < 6; n++) await money(n, D.split, 'claude-code', 'interactive', '10')
  await money(6, D.split, 'claude-code', 'interactive', '100')
  for (let n = 0; n < 5; n++) {
    await recon(n, D.split, 'copilot_interactive', '3')
    await recon(n, D.split, 'copilot_code_review', '7')
    await money(n, D.split, 'copilot-cli', 'interactive', '3')
    await money(n, D.split, 'copilot-cli', 'code-review', '7')
  }
  await recon(0, D.app, 'copilot_interactive', '20', ['interactive', 'code-review'])
  await money(0, D.app, 'copilot-cli', 'interactive', '20')
  await money(1, D.split, 'copilot-agent', 'coding-agent', '4')
  await t.client`INSERT INTO actual_spend (teammate_id, region_id, org_unit_id, date, tool, input_tokens, output_tokens, cost_usd, source, dimension_source)
    VALUES (${people[2]!.id}::uuid, ${region.a}::uuid, ${unit.a}::uuid, ${D.split}::date, 'claude-cowork', 1, 1, 5, 'anthropic-analytics-api', 'ingest-snapshot')`
  await money(3, D.first, 'claude-code', 'interactive', '1')
  await money(3, shiftUtcDay(D.first, -1), 'claude-code', 'interactive', '1000')
  await money(3, shiftUtcDay(day, 1), 'claude-code', 'interactive', '1000')
  await buildUsageRollup(t.db)
}, 180_000)
afterAll(async () => { await stopTestDb(t) })

describe('GET /api/v1/finops/money-by-work', () => {
  it('has nothing to show before the first finished lever day', async () => {
    expect(await get()).toEqual({ leverDay: null, usd: 0, people: 0, rows: [] })
    await t.client`INSERT INTO finops_lever_run (day, people, history) VALUES (${day}::date, 7, '{}'::jsonb)`
  })

  it('takes review out of the Copilot day, keeps an unpriced day whole, and reads the levers\' own 28 days', async () => {
    const b = await get()
    expect(rowsOf(b)).toEqual({ coding: [176, 7], review: [35, 5], agents: [4, 1], knowledge: [5, 1], unsplit: [20, 1] })
    expect(b.rows.at(-1)!.key).toBe('unsplit')
    expect(b).toMatchObject({ leverDay: day, people: 7 })
    const { startIso, endIso } = leverWindow(day)
    const all = await spendDaily(t.db, { scope: { clamp: wholeCompanyUsage }, window: { startIso, endIso } })
    expect(b.usd).toBeCloseTo(all.rows.reduce((a, r) => a + r.usd, 0), 4)
    expect(b.usd).toBeCloseTo(240, 4)
  })

  it('shows a kind of work with one person as its own row, and the rows add up', async () => {
    const b = await get()
    expect(b.rows.filter((r) => r.people === 1).map((r) => r.key)).toEqual(['knowledge', 'agents', 'unsplit'])
    expect(b.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(b.usd, 4)
  })

  it('a region counts the people placed there now', async () => {
    expect(rowsOf(await get({ region: region.b }))).toEqual({ coding: [100, 1] })
    expect((await get({ region: region.a })).usd).toBeCloseTo(140, 4)
  })

  it('leaves out an enrolment stand-in, whose claimed email is unverified', async () => {
    const before = await get()
    await t.client`UPDATE teammate SET provisional = true WHERE id = ${people[5]!.id}::uuid`
    try {
      const b = await get()
      expect(b.people).toBe(before.people - 1)
      expect(b.usd).toBeCloseTo(before.usd - 10, 4)
    } finally {
      await t.client`UPDATE teammate SET provisional = false WHERE id = ${people[5]!.id}::uuid`
    }
  })

  it('refuses a developer without the FinOps grant', async () => {
    await expect(get({}, NO_GRANT)).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('a review row larger than its Copilot day', () => {
  it('leaves the day whole and unsplit instead of showing negative spend', async () => {
    const { spendByWorkKind } = await import('../../../server/usage/spend')
    await money(4, D.stale, 'copilot-cli', 'interactive', '2')
    await buildUsageRollup(t.db)
    await money(4, D.stale, 'copilot-cli', 'code-review', '9')
    const { startIso, endIso } = leverWindow(day)
    const rows = await spendByWorkKind(t.db, {
      scope: { clamp: wholeCompanyUsage, gate: { settledThrough: day, todayUtc: shiftUtcDay(day, 1) } }, window: { startIso, endIso },
    })
    expect(rows.every((r) => r.usd > 0)).toBe(true)
    expect(rows.filter((r) => r.teammateId === people[4]!.id && r.kind === null).map((r) => r.usd)).toEqual([2])
  })
})

describe('OpenAI Codex usage with no price', () => {
  const INSTANCE = '9a1e0000-0000-4000-8000-0000000e0900'
  const flags = (b: MoneyByWorkBody) => ({ total: b.lower_bound, rows: Object.fromEntries(b.rows.map((r) => [r.key, r.lower_bound])) })

  it('makes the total and the coding row a floor, for the organisation and its region only; alone, it is a row at 0 that says so', async () => {
    const [rc] = await t.db.insert(schema.region).values({ code: 'mwc', displayName: 'Region c' }).returning()
    const [uc] = await t.db.insert(schema.orgUnit).values({ regionId: rc!.id, path: 'c', code: 'c', displayName: 'c', unitType: 'bu', isCostOwningUnit: true }).returning()
    const [only] = await t.db.insert(schema.teammate).values({ id: '9a1e0000-0000-4000-8000-0000000e0007', entraOid: 'oid-mw-7', email: 'p7@mw.test', regionId: rc!.id, orgUnitId: uc!.id }).returning()
    await t.db.insert(schema.instanceAttestation).values({
      instanceId: INSTANCE, principalOid: 'oid-mw-6', teammateId: people[6]!.id, projectCodeHash: 'h-mw', rawProjectCode: 'MW',
      tool: 'codex', sessionTokenHash: 'tok-mw', tsStart: new Date(`${D.first}T00:00:00Z`), regionId: region.b, orgUnitId: unit.b, costOwningUnitId: unit.b,
    })
    const place = [[people[6]!.id, region.b, unit.b], [only!.id, rc!.id, uc!.id]] as const
    for (const [i, [who, r, u]] of place.entries()) {
      await t.client`INSERT INTO attribution_record
          (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
           tokens, cost_usd, project_basis, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
        VALUES (${INSTANCE}::uuid, ${`conv-mw-${i}`}, ${who}::uuid, ${r}::uuid, ${u}::uuid, ${u}::uuid, 'codex', 'gpt-5', 'input',
                0, '0', 'person-none', 'tier-1', 'estimated', ${`${D.split}T12:00:00Z`}::timestamptz, ${`9a1e0000-0000-4000-8000-0000000e091${i}`}::uuid,
                ${JSON.stringify({ cost_availability: 'rate-unavailable', openai_credit_micros: 25_000 })}::jsonb)`
    }
    await rebuildUsageRollup(t.db)
    const all = await get()
    expect(flags(all).total).toBe(true)
    expect(flags(all).rows).toMatchObject({ coding: true, review: undefined, knowledge: undefined })
    expect(flags(await get({ region: region.a })).total).toBeUndefined()
    expect(await get({ region: region.b })).toMatchObject({ usd: 100, lower_bound: true })
    expect(await get({ region: rc!.id })).toEqual({
      leverDay: day, usd: 0, people: 1, lower_bound: true, rows: [{ key: 'coding', usd: 0, people: 1, lower_bound: true }],
    })
  })
})

describe('Microsoft 365 credits with no price', () => {
  it('make knowledge work a floor until a price covers the month', async () => {
    await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)
      ON CONFLICT (key) DO UPDATE SET m365_copilot = true`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO m365_person_day (teammate_id, day, credits, session_count, region_id, org_unit_id, cost_owning_unit_id, pulled_at)
      VALUES (${people[4]!.id}::uuid, ${D.split}::date, 500, 1, ${region.a}::uuid, ${unit.a}::uuid, ${unit.a}::uuid, now() - interval '1 hour')`
    await rebuildUsageRollup(t.db)
    const knowledge = async () => (await get({ region: region.a })).rows.find((r) => r.key === 'knowledge')
    expect(await knowledge()).toEqual({ key: 'knowledge', usd: 5, people: 2, lower_bound: true })
    await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', '2020-01-01', 0.01)`
    await rebuildUsageRollup(t.db)
    expect(await knowledge()).toEqual({ key: 'knowledge', usd: 10, people: 2 })
  })
})
