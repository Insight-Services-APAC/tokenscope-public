// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import homeGet from '../../../server/api/v1/me/home.get'
import type { MyProjectPart, RealCostSummary } from '../../../shared/schemas/my-month'

let t: TestDb
let region = ''
let unit = ''
const who: Record<string, string> = {}
const proj: Record<string, string> = {}
const TODAY = new Date().toISOString().slice(0, 10)

const home = async (key: string) =>
  (await homeGet(routeEvent({
    method: 'GET',
    session: { teammateId: who[key], email: `${key}@hp.test`, displayName: key, role: 'developer', regionId: region, orgPath: 'hp', issuedAt: new Date().toISOString() } as Session,
  }))) as { projects: MyProjectPart[]; real_cost: RealCostSummary }

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'hp', displayName: 'HP' }).returning()
  region = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId: region, path: 'hp', code: 'hp-bu', displayName: 'HP', unitType: 'bu', isCostOwningUnit: true }).returning()
  unit = ou!.id
  for (const k of ['lead', 'dev', 'idle', 'norate', 'left']) {
    const [p] = await t.db.insert(schema.teammate).values({ entraOid: `oid-hp-${k}`, email: `${k}@hp.test`, regionId: region, orgUnitId: unit }).returning()
    who[k] = p!.id
  }
  for (const k of ['shared', 'plain']) {
    const [p] = await t.db.insert(schema.project).values({ code: `HP-${k}`, codeHash: `h-hp-${k}`, displayName: `Project ${k}`, type: 'billable', regionId: region, costOwningUnitId: unit }).returning()
    proj[k] = p!.id
  }
  for (const [p, m, role] of [['shared', 'lead', 'manager'], ['shared', 'dev', 'member'], ['plain', 'dev', 'member']] as const) {
    await t.db.insert(schema.projectAssignment).values({ projectId: proj[p]!, teammateId: who[m]!, role, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
  }
  const [audit] = await t.db.insert(schema.auditEvent).values({ eventType: 'allocation-created', actorSystem: 'test', payload: {} }).returning()
  await t.client`INSERT INTO allocation (scope_type, scope_id, effective, budget_usd, allocation_kind, audit_event_id)
    VALUES ('project', ${proj.shared!}::uuid, '[2026-01-01, 2099-01-01)'::tstzrange, 1000, 'baseline', ${audit!.id}::uuid)`
  await t.db.insert(schema.unaccountedUsage).values({ teammateId: who.dev!, regionId: region, orgUnitId: unit, day: TODAY, tool: 'claude-code', surface: 'interactive', costUsd: '12', tokens: 10n, projectId: proj.plain!, projectBasis: 'person-tag' })
  await t.client`INSERT INTO personal_subscription_declaration (teammate_id, tool, subscription_type, monthly_cost_usd)
    VALUES (${who.dev!}::uuid, 'claude-code', 'Max', 200)`
  const [device] = await t.db.insert(schema.instanceAttestation).values({
    instanceId: '9a1e0000-0000-4000-8000-000000000900', principalOid: 'oid-hp-norate', teammateId: who.norate!, tool: 'codex',
    projectCodeHash: 'h-hp-norate', rawProjectCode: 'hp', sessionTokenHash: 'tok-hp-norate', tsStart: new Date('2026-01-01T00:00:00Z'),
    regionId: region, orgUnitId: unit, costOwningUnitId: unit,
  }).returning()
  await t.client`INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
    VALUES (${device!.instanceId}::uuid, 'hp-norate', ${who.norate!}::uuid, ${region}::uuid, ${unit}::uuid, ${unit}::uuid, 'codex', 'mystery-model', 'input',
            1000, 0, 'tier-1', 'estimated', ${`${TODAY}T00:00:00Z`}::timestamptz, gen_random_uuid(), '{"cost_availability":"rate-unavailable"}'::jsonb)`
  await t.db.insert(schema.projectAssignment).values({ projectId: proj.shared!, teammateId: who.left!, role: 'manager', effective: sql`tstzrange('2026-01-01', now() - interval '1 second')` })
  await t.db.insert(schema.projectAssignment).values({ projectId: proj.plain!, teammateId: who.left!, role: 'member', effective: sql`tstzrange(now() + interval '1 day', NULL)` })
  await t.db.insert(schema.unaccountedUsage).values({ teammateId: who.left!, regionId: region, orgUnitId: unit, day: TODAY, tool: 'claude-code', surface: 'interactive', costUsd: '8', tokens: 10n, projectId: proj.shared!, projectBasis: 'person-tag' })
  await buildUsageRollup(t.db)
}, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

describe('GET /api/v1/me/home: my projects and what the month really cost', () => {
  it('states each project I am on with my use, my part of its budget and my role, most used first', async () => {
    expect((await home('dev')).projects).toEqual([
      { code: 'HP-plain', name: 'Project plain', role: 'member', used_usd: '12.00', at_least: false, part_usd: null, equal_split: false },
      { code: 'HP-shared', name: 'Project shared', role: 'member', used_usd: '0.00', at_least: false, part_usd: '500.00', equal_split: true },
    ])
    expect((await home('lead')).projects).toEqual([
      { code: 'HP-shared', name: 'Project shared', role: 'manager', used_usd: '0.00', at_least: false, part_usd: '500.00', equal_split: true },
    ])
    expect((await home('idle')).projects).toEqual([])
  })

  it('names use on a project I am no longer on without a role or a part, and leaves out one I have not joined yet', async () => {
    expect((await home('left')).projects).toEqual([
      { code: 'HP-shared', name: 'Project shared', role: 'none', used_usd: '8.00', at_least: false, part_usd: null, equal_split: false },
    ])
  })

  it('carries the real cost summary, which differs only for a person with a flat plan here', async () => {
    expect((await home('dev')).real_cost).toEqual({ differs: true, total_usd: '200.00', at_least: false })
    expect((await home('lead')).real_cost.differs).toBe(false)
  })

  it('use that has no price yet makes the total "at least", not an exact nothing', async () => {
    expect((await home('norate')).real_cost).toMatchObject({ at_least: true, total_usd: '0.00' })
  })

  it('counts each tool it read for the month, so use whose cost nobody knows makes the total "at least"', async () => {
    expect((await home('idle')).real_cost.at_least).toBe(false)
    await t.db.insert(schema.unaccountedUsage).values({ teammateId: who.idle!, regionId: region, orgUnitId: unit, day: TODAY, tool: 'copilot-cli', surface: 'interactive', costUsd: '7', tokens: 10n })
    expect((await home('idle')).real_cost).toMatchObject({ differs: false, at_least: true, total_usd: '0.00' })
  })
})
