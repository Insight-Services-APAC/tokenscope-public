import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { reportCondition, clearCondition } from '../../../server/alerts'
import { syncBudgetAlerts, type BudgetAlertFacts } from '../../../server/alerts/budget-alerts'
import { PREVIEW_OFF_HANDLERS, runPreviewOffHandlers } from '../../../server/preview/off-handlers'

type Who =
  | 'platform'
  | 'financeHolder'
  | 'financeExpired'
  | 'financeRevoked'
  | 'regionAdmin'
  | 'ownerA'
  | 'ownerB'
  | 'dev'
  | 'manager'
  | 'unseenPlatform'

let t: TestDb
const who = {} as Record<Who, string>
let unitA = ''
let unitB = ''
let project = ''
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const NOW = new Date('2026-11-25T10:00:00Z')

beforeAll(async () => {
  t = await startTestDb()
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.db.execute(sql`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`)
  const [rA] = await t.db.insert(schema.region).values({ code: 'ba-a', displayName: 'A' }).returning()
  const unit = async (code: string) =>
    (
      await t.db
        .insert(schema.orgUnit)
        .values({ regionId: rA!.id, path: `ba.${code}`, code, displayName: `Unit ${code}`, unitType: 'bu', isCostOwningUnit: true })
        .returning()
    )[0]!.id
  unitA = await unit('uA')
  unitB = await unit('uB')
  const person = async (key: Who, role: string, signedIn = true) => {
    who[key] = (
      await t.db
        .insert(schema.teammate)
        .values({
          entraOid: `ba-${key}`,
          email: `${key}@budget-alerts.test`,
          role,
          regionId: rA!.id,
          orgUnitId: unitA,
          signedInAt: signedIn ? new Date() : null,
        })
        .returning()
    )[0]!.id
  }
  await person('platform', 'platform-admin')
  await person('unseenPlatform', 'platform-admin', false)
  await person('financeHolder', 'developer')
  await person('financeExpired', 'developer')
  await person('financeRevoked', 'developer')
  await person('regionAdmin', 'admin')
  await person('ownerA', 'developer')
  await person('ownerB', 'developer')
  await person('dev', 'developer')
  await person('manager', 'manager')
  await t.db.execute(sql`
    INSERT INTO report_access_grant (teammate_id, permission, expires_at, revoked_at, revoked_by) VALUES
      (${who.financeHolder}::uuid, 'finance', NULL, NULL, NULL),
      (${who.financeExpired}::uuid, 'finance', now() - interval '1 day', NULL, NULL),
      (${who.financeRevoked}::uuid, 'finance', NULL, now() - interval '1 hour', ${who.financeHolder}::uuid)`)
  await t.db.execute(sql`
    INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES
      (${unitA}::uuid, ${who.ownerA}::uuid), (${unitB}::uuid, ${who.ownerB}::uuid)`)
  project = (
    await t.db
      .insert(schema.project)
      .values({ code: 'BA-1', codeHash: 'h-ba-1', displayName: 'BA-1', type: 'billable', regionId: rA!.id, costOwningUnitId: unitA })
      .returning()
  )[0]!.id
  await t.db.execute(sql`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${project}::uuid, ${who.manager}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`)
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

async function live(teammateId: string, category: string) {
  return [
    ...(await t.db.execute<{ subject: string; lines: number }>(sql`
      SELECT subject, jsonb_array_length(body->'lines')::int AS lines
        FROM inbox_item
       WHERE recipient_teammate_id = ${teammateId}::uuid AND category = ${category}
         AND ack_state IN ('unread', 'read', 'acknowledged')`)),
  ]
}

async function recipients(category: string): Promise<Who[]> {
  const out: Who[] = []
  for (const k of Object.keys(who) as Who[]) if ((await live(who[k], category)).length > 0) out.push(k)
  return out.sort()
}

async function openCount(kind: string): Promise<number> {
  const [r] = [
    ...(await t.db.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM alert_condition WHERE kind = ${kind} AND cleared_at IS NULL`)),
  ]
  return r!.n
}

const overFacts = (): BudgetAlertFacts => ({
  tools: [
    { tool: 'anthropic', forecastYearCents: 150_000_00, budgetYearCents: 100_000_00 },
    { tool: 'github', forecastYearCents: 40_000_00, budgetYearCents: 50_000_00 },
    { tool: 'microsoft', forecastYearCents: 90_000_00, budgetYearCents: null },
  ],
  company: { forecastYearCents: 300_000_00, budgetYearCents: 250_000_00 },
  units: [{ unitId: unitA, unitName: 'Unit uA', regionId: null, spendMonthCents: 12_000_00, budgetMonthCents: 10_000_00 }],
  unusedSeats: { count: 7, monthlyCostCents: 273_00 },
})

const twoUnitsOver = (): BudgetAlertFacts => ({
  units: [
    { unitId: unitA, unitName: 'Unit uA', spendMonthCents: 12_000_00, budgetMonthCents: 10_000_00 },
    { unitId: unitB, unitName: 'Unit uB', spendMonthCents: 2_000_00, budgetMonthCents: 1_000_00 },
  ],
})

const nothingOver = (): BudgetAlertFacts => ({
  tools: [{ tool: 'anthropic', forecastYearCents: 90_000_00, budgetYearCents: 100_000_00 }],
  company: { forecastYearCents: 200_000_00, budgetYearCents: 250_000_00 },
  units: [{ unitId: unitA, unitName: 'Unit uA', spendMonthCents: 5_000_00, budgetMonthCents: 10_000_00 }],
  unusedSeats: { count: 0, monthlyCostCents: 0 },
})

describe('finance-readers audience', () => {
  it('reaches platform admins and active finance grant holders, and nobody else', async () => {
    const r = await syncBudgetAlerts(t.db, { now: NOW, facts: overFacts() })
    expect(r.raised).toBe(4)
    const expected: Who[] = ['financeHolder', 'platform']
    expect(await recipients('ai-budget-tool-forecast')).toEqual(expected)
    expect(await recipients('ai-budget-company-forecast')).toEqual(expected)
    expect(await recipients('ai-budget-unit-over')).toEqual(expected)
    expect(await recipients('ai-budget-unused-seats')).toEqual(expected)
  })

  it('does not reach a region admin without finance, an expired or revoked grant, or someone who never signed in', async () => {
    const got = await recipients('ai-budget-tool-forecast')
    for (const k of ['regionAdmin', 'financeExpired', 'financeRevoked', 'unseenPlatform', 'dev', 'manager', 'ownerA'] as Who[]) {
      expect(got, k).not.toContain(k)
    }
  })

  it('one tool over budget gives one line; a tool with no budget or inside it gives none', async () => {
    const items = await live(who.platform, 'ai-budget-tool-forecast')
    expect(items).toHaveLength(1)
    expect(items[0]!.lines).toBe(1)
    expect(items[0]!.subject).toContain('Claude')
  })
})

describe('unit-owner audience', () => {
  it('reaches only the owner of the unit the alert is about', async () => {
    expect(await recipients('ai-budget-unit-over-owner')).toEqual(['ownerA'])
    expect((await live(who.ownerA, 'ai-budget-unit-over-owner'))[0]!.subject).toContain('Your Business Unit')
    expect(await live(who.ownerB, 'ai-budget-unit-over-owner')).toHaveLength(0)
  })

  it('a second unit over its budget reaches its own owner and not the first owner', async () => {
    await syncBudgetAlerts(t.db, { now: NOW, facts: twoUnitsOver() })
    const a = await live(who.ownerA, 'ai-budget-unit-over-owner')
    const b = await live(who.ownerB, 'ai-budget-unit-over-owner')
    expect(a[0]!.lines).toBe(1)
    expect(b[0]!.lines).toBe(1)
    expect(b[0]!.subject).toContain('Unit uB')
    expect((await live(who.platform, 'ai-budget-unit-over'))[0]!.lines).toBe(2)
  })

  it('a revoked ownership no longer receives the unit alert on the next evaluation', async () => {
    await t.db.execute(sql`UPDATE cou_owner SET revoked_at = now() WHERE teammate_id = ${who.ownerB}::uuid`)
    expect(await live(who.ownerB, 'ai-budget-unit-over-owner')).toHaveLength(1)
    await syncBudgetAlerts(t.db, { now: NOW, facts: twoUnitsOver() })
    expect(await live(who.ownerB, 'ai-budget-unit-over-owner')).toHaveLength(0)
    await t.db.execute(sql`UPDATE cou_owner SET revoked_at = NULL WHERE teammate_id = ${who.ownerB}::uuid`)
  })
})

describe('raise and clear', () => {
  it('evaluating the same figures twice changes nothing', async () => {
    await syncBudgetAlerts(t.db, { now: NOW, facts: overFacts() })
    const before = await openCount('ai-budget-tool-forecast')
    const again = await syncBudgetAlerts(t.db, { now: NOW, facts: overFacts() })
    expect(await openCount('ai-budget-tool-forecast')).toBe(before)
    expect(before).toBe(1)
    expect(again.cleared).toBe(0)
    expect((await live(who.platform, 'ai-budget-tool-forecast'))[0]!.lines).toBe(1)
  })

  it('an omitted section is left alone', async () => {
    const r = await syncBudgetAlerts(t.db, { now: NOW, facts: { unusedSeats: null } })
    expect(r.cleared).toBe(1)
    expect(await openCount('ai-budget-unused-seats')).toBe(0)
    expect(await openCount('ai-budget-company-forecast')).toBe(1)
    expect(await openCount('ai-budget-tool-forecast')).toBe(1)
  })

  it('an absent unusedSeats fact (unknown input) leaves the open alert; null clears it', async () => {
    const now = new Date('2027-03-10T10:00:00Z')
    await syncBudgetAlerts(t.db, { now, facts: overFacts() })
    expect(await openCount('ai-budget-unused-seats')).toBe(1)
    const r = await syncBudgetAlerts(t.db, { now, facts: { tools: overFacts().tools } })
    expect(r.cleared).toBe(0)
    expect(await openCount('ai-budget-unused-seats')).toBe(1)
    await syncBudgetAlerts(t.db, { now, facts: { unusedSeats: null } })
    expect(await openCount('ai-budget-unused-seats')).toBe(0)
  })

  it('an estimated idle count says about N in the alert line', async () => {
    await syncBudgetAlerts(t.db, { now: new Date('2027-04-10T10:00:00Z'), facts: { unusedSeats: { count: 5, monthlyCostCents: 150_00, estimated: true } } })
    const [row] = [...(await t.db.execute<{ line: string }>(sql`SELECT facts->>'line' AS line FROM alert_condition WHERE kind = 'ai-budget-unused-seats' AND cleared_at IS NULL`))]
    expect(row?.line).toMatch(/^About 5 paid seats are not in use, costing about \$150 a month/)
  })

  it('closes what no longer holds, in every inbox', async () => {
    await syncBudgetAlerts(t.db, { now: NOW, facts: overFacts() })
    await syncBudgetAlerts(t.db, { now: NOW, facts: nothingOver() })
    for (const kind of [
      'ai-budget-tool-forecast',
      'ai-budget-company-forecast',
      'ai-budget-unit-over',
      'ai-budget-unit-over-owner',
      'ai-budget-unused-seats',
    ]) {
      expect(await openCount(kind), kind).toBe(0)
      expect(await recipients(kind), kind).toEqual([])
    }
  })

  it('a key closed earlier in its month stays quiet when the figures go over again', async () => {
    await syncBudgetAlerts(t.db, { now: NOW, facts: overFacts() })
    for (const kind of [
      'ai-budget-tool-forecast',
      'ai-budget-company-forecast',
      'ai-budget-unit-over',
      'ai-budget-unit-over-owner',
      'ai-budget-unused-seats',
    ]) {
      expect(await openCount(kind), kind).toBe(0)
      expect(await recipients(kind), kind).toEqual([])
    }
  })

  it('a new month is a new episode: the old month closes and the new one opens', async () => {
    await syncBudgetAlerts(t.db, { now: NOW, facts: overFacts() })
    const next = new Date('2026-12-02T10:00:00Z')
    await syncBudgetAlerts(t.db, { now: next, facts: overFacts() })
    expect(await openCount('ai-budget-tool-forecast')).toBe(1)
    const [r] = [
      ...(await t.db.execute<{ subject_key: string }>(sql`
        SELECT subject_key FROM alert_condition WHERE kind = 'ai-budget-tool-forecast' AND cleared_at IS NULL`)),
    ]
    expect(r!.subject_key).toBe('ai-budget-tool-forecast:anthropic:2026-12')
  })

  it('links to the AI budget tab', async () => {
    const [r] = [
      ...(await t.db.execute<{ href: string | null }>(sql`
        SELECT body->>'href' AS href FROM inbox_item
         WHERE recipient_teammate_id = ${who.ownerA}::uuid AND category = 'ai-budget-unit-over-owner'
           AND ack_state IN ('unread', 'read', 'acknowledged')`)),
    ]
    expect(r!.href).toBe(`/reporting?scope=ai-budget&view=by-unit&unit=${unitA}`)
  })
})

describe('the switch', () => {
  it('turning ai-budget off closes every budget alert', async () => {
    await syncBudgetAlerts(t.db, { now: new Date('2027-01-10T10:00:00Z'), facts: overFacts() })
    expect(await openCount('ai-budget-company-forecast')).toBe(1)
    await t.db.execute(sql`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`)
    await runPreviewOffHandlers(t.db, ['ai-budget'], PREVIEW_OFF_HANDLERS)
    for (const kind of ['ai-budget-tool-forecast', 'ai-budget-company-forecast', 'ai-budget-unit-over', 'ai-budget-unit-over-owner', 'ai-budget-unused-seats']) {
      expect(await openCount(kind), kind).toBe(0)
      expect(await recipients(kind), kind).toEqual([])
    }
  })

  it('evaluating while the switch is off raises nothing', async () => {
    const r = await syncBudgetAlerts(t.db, { now: NOW, facts: overFacts() })
    expect(r).toMatchObject({ raised: 0, switchedOff: true })
    expect(await openCount('ai-budget-tool-forecast')).toBe(0)
    await t.db.execute(sql`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`)
  })
})

describe('existing audiences are unchanged', () => {
  it('self reaches only that person', async () => {
    const r = await reportCondition(t.db, 'went-silent', { key: 'instance:budget-alerts', teammateId: who.dev }, { line: 'Quiet device' })
    expect(r.delivered).toBe(1)
    expect(await recipients('went-silent')).toEqual(['dev'])
    await clearCondition(t.db, 'went-silent', 'instance:budget-alerts')
  })

  it("project-people reaches the project's manager and no finance reader or unit owner", async () => {
    await reportCondition(
      t.db,
      'project-ending-soon',
      { key: `project:${project}:ending`, projectId: project },
      { line: 'BA-1 ends soon' },
    )
    expect(await recipients('project-ending-soon')).toEqual(['manager'])
    await clearCondition(t.db, 'project-ending-soon', `project:${project}:ending`)
  })
})
