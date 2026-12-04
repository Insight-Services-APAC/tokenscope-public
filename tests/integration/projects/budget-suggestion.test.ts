// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import { resolveServerClock } from '../../../shared/reports/clock'
import { suggestMonthlyBudget } from '../../../server/projects/budget-suggestion'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import suggestedBudgetGet from '../../../server/api/v1/pickers/suggested-budget.get'

const held = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../server/db/index', async (orig) => {
  const real = await orig<typeof import('../../../server/db/index')>()
  return { ...real, getDb: () => (held.db ?? real.getDb()) as ReturnType<typeof real.getDb> }
})

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const DEV = U(2)
const INSTANCE = randomUUID()
const CLOCK = resolveServerClock(new Date('2026-12-03T10:00:00Z'))

let t: TestDb
let regionId = ''
let unitId = ''

async function mkProject(code: string, createdAt: string, endDate: string, type = 'billable'): Promise<string> {
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at, end_date, wbs_code)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, ${type}, ${regionId}::uuid, ${unitId}::uuid, ${createdAt}::timestamptz, ${endDate}::timestamptz, 'WBS-1')
    RETURNING id::text AS id`
  return p!.id
}

async function spend(projectId: string, at: string, usd: string) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE,
    claudeSessionId: `conv-${randomUUID().slice(0, 8)}`,
    teammateId: DEV,
    projectId,
    regionId,
    orgUnitId: unitId,
    costOwningUnitId: unitId,
    tool: 'claude-code',
    model: 'claude-fable-5',
    tokenType: 'output',
    tokens: 1000n,
    costUsd: usd,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(at),
    sourceRunId: randomUUID(),
    activity: null,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('bsg', 'BSG') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'bsg', 'default', 'BSG', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
    VALUES (${DEV}::uuid, ${'oid-' + DEV}, ${DEV + '@x.test'}, 'Dev', ${regionId}::uuid, ${unitId}::uuid, 'developer', now())`
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-' + DEV,
    teammateId: DEV,
    tool: 'claude-code',
    sessionTokenHash: 'h-bsg-dev',
    regionId,
    orgUnitId: unitId,
    attestationState: 'unassigned',
  })

  const a = await mkProject('BSG-A', '2026-01-01T08:00:00Z', '2026-03-31T00:00:00Z')
  await spend(a, '2026-02-10T10:00:00Z', '900.000000')
  await spend(a, '2026-04-15T10:00:00Z', '5000.000000')
  const b = await mkProject('BSG-B', '2026-03-01T08:00:00Z', '2026-03-31T00:00:00Z')
  await spend(b, '2026-01-10T10:00:00Z', '3000.000000')
  const c = await mkProject('BSG-C', '2026-02-01T08:00:00Z', '2026-03-15T00:00:00Z')
  await spend(c, '2026-03-10T10:00:00Z', '600.000000')
  await spend(c, '2026-03-20T10:00:00Z', '400.000000')
  await mkProject('BSG-D', '2026-01-01T08:00:00Z', '2026-03-31T00:00:00Z')
  const e = await mkProject('BSG-E', '2026-10-01T08:00:00Z', '2026-12-03T00:00:00Z')
  await spend(e, '2026-11-05T10:00:00Z', '9000.000000')
  const f = await mkProject('BSG-F', '2026-02-01T08:00:00Z', '2026-02-28T00:00:00Z', 'internal')
  await spend(f, '2026-02-10T10:00:00Z', '280.000000')
  const g = await mkProject('BSG-G', '2026-03-20T08:00:00Z', '2026-03-31T00:00:00Z', 'internal')
  await spend(g, '2026-03-01T10:00:00Z', '310.000000')
  const h = await mkProject('BSG-H', '2026-02-01T08:00:00Z', '2026-02-20T00:00:00Z', 'internal')
  await spend(h, '2026-02-10T10:00:00Z', '100.000000')
  const i = await mkProject('BSG-I', '2026-01-01T08:00:00Z', '2026-03-31T00:00:00Z', 'internal')
  await spend(i, '2026-02-01T10:00:00Z', '900.000000')
  await buildUsageRollup(t.db)
  held.db = t.db
}, 180_000)

afterAll(async () => {
  held.db = null
  if (t) await stopTestDb(t)
}, 30_000)

describe('suggested monthly budget from ended projects', () => {
  it('counts each project in its own life, leaves out the unspent and the unsettled, and pins the figures', async () => {
    const s = await suggestMonthlyBudget(t.db as never, { type: 'billable', regionId }, CLOCK.settledThrough)
    expect(s).toEqual({ count: 3, median_usd: '425.00', min_usd: '304.00', max_usd: '1127.00' })
  })

  it('measures the minimum life in inclusive UTC days from the earliest of creation and first spend', async () => {
    const s = await suggestMonthlyBudget(t.db as never, { type: 'internal', regionId }, CLOCK.settledThrough)
    expect(s).toEqual({ count: 3, median_usd: '304.00', min_usd: '304.00', max_usd: '304.00' })
  })

  it('suggests nothing for another region', async () => {
    const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('bsg2', 'BSG2') RETURNING id::text AS id`
    expect(await suggestMonthlyBudget(t.db as never, { type: 'billable', regionId: r!.id }, CLOCK.settledThrough)).toBeNull()
  })
})

describe('the suggested-budget route (issue 1013)', () => {
  const ask = (query: Record<string, string>) => {
    const e = routeEvent({
      method: 'GET',
      session: { teammateId: DEV, email: `${DEV}@x.test`, displayName: 'Dev', role: 'developer', regionId, orgPath: 'bsg', issuedAt: new Date().toISOString() } as Session,
      query,
    })
    e.context.serverClock = CLOCK
    return suggestedBudgetGet(e)
  }

  it('answers a signed-in person with the same figures the module gives, through the request clock', async () => {
    expect(await ask({ type: 'billable', region_id: regionId })).toEqual({
      suggestion: { count: 3, median_usd: '425.00', min_usd: '304.00', max_usd: '1127.00' },
    })
  })

  it('answers null for a type with no ended projects that qualify', async () => {
    expect(await ask({ type: 'pursuit', region_id: regionId })).toEqual({ suggestion: null })
  })

  it('refuses a malformed query with 400', async () => {
    await expect(ask({ type: 'billable', region_id: 'not-a-uuid' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(ask({ type: 'nonsense', region_id: regionId })).rejects.toMatchObject({ statusCode: 400 })
  })
})
