// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { evaluateBaseAllowance } from '../../../server/alerts/base-allowance'
import { reportCondition, startRun } from '../../../server/alerts/engine'
import { runBudgetAlert } from '../../../server/workers/budget-alert'
import { getUnallocatedSummary } from '../../../server/utils/me-queries'

let t: TestDb
let regionId: string
let unitId: string
let rateCardId: string
let rateCardVersion: number
const PERSON = '9a1e0000-0000-4000-8000-0000000b0a01'
const QUIET = '9a1e0000-0000-4000-8000-0000000b0a02'
const savedAllowance = process.env.NUXT_BASE_ALLOWANCE_USD

const MAY = new Date('2026-05-15T12:00:00Z')
const JUNE = new Date('2026-06-02T12:00:00Z')

async function spend(teammateId: string, usd: string, at: Date, projectId: string | null = null): Promise<void> {
  const id = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: id, principalOid: `oid-${id}`, teammateId, projectCodeHash: `h-${id.slice(0, 8)}`, rawProjectCode: 'X',
    tool: 'claude-code', sessionTokenHash: `tok-${id}`, tsStart: at, regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId: id, teammateId, projectId, regionId, orgUnitId: unitId, costOwningUnitId: unitId, tool: 'claude-code',
    model: 'claude-opus-4-1', tokenType: 'output', tokens: 1000n, costUsd: usd, rateCardId, rateCardVersion,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: at,
  })
}

const conditions = (teammateId: string) =>
  t.client<{ id: string; subject_key: string; open: boolean; facts: Record<string, unknown> }[]>`
    SELECT id::text AS id, subject_key, (cleared_at IS NULL) AS open, facts::jsonb AS facts
      FROM alert_condition WHERE kind = 'base-allowance' AND teammate_id = ${teammateId}::uuid ORDER BY opened_at`

beforeAll(async () => {
  t = await startTestDb()
  process.env.NUXT_BASE_ALLOWANCE_USD = '100'
  const [r] = await t.db.insert(schema.region).values({ code: 'ba-allow', displayName: 'BA' }).returning()
  regionId = r!.id
  const [u] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'baa.svc', code: 'baa-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  unitId = u!.id
  for (const [id, key] of [[PERSON, 'p'], [QUIET, 'q']] as const) {
    await t.db.insert(schema.teammate).values({ id, entraOid: `oid-baa-${key}`, email: `baa-${key}@x.test`, regionId, orgUnitId: unitId, signedInAt: new Date() })
  }
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  rateCardId = rc!.id
  rateCardVersion = rc!.version
}, 120_000)

afterAll(async () => {
  if (savedAllowance === undefined) delete process.env.NUXT_BASE_ALLOWANCE_USD
  else process.env.NUXT_BASE_ALLOWANCE_USD = savedAllowance
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM attribution_record WHERE teammate_id IN (${PERSON}::uuid, ${QUIET}::uuid)`
  // why(invariant): an earlier case's condition would be read back first (ordered by opened_at) with its old figures.
  await t.client`DELETE FROM alert_condition WHERE kind = 'base-allowance'`
})

describe('the base-allowance alert', () => {
  it('opens one item over the allowance, keeps it one as the figure grows, and clears when tagging brings it back', async () => {
    await spend(PERSON, '105.00', new Date('2026-05-10T10:00:00Z'))
    const first = await evaluateBaseAllowance(t.db, MAY)
    expect(first.open).toBe(1)
    const [c1] = await conditions(PERSON)
    expect(c1).toMatchObject({ subject_key: 'base-allowance:' + PERSON + ':2026-05', open: true })
    expect(c1!.facts).toMatchObject({ month: '2026-05', allowanceUsd: 100, unallocatedUsd: 105, openUsd: 105, steps: ['ask-to-be-added', 'tag-items'], href: '/projects' })
    expect(String(c1!.facts.line)).toContain('Nothing is blocked. First, ask a project manager to add you')
    expect(String(c1!.facts.line)).toMatch(/Last, tag what is left[^.]*\.$/)

    await spend(PERSON, '20.00', new Date('2026-05-11T10:00:00Z'))
    await evaluateBaseAllowance(t.db, MAY)
    const rows = await conditions(PERSON)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe(c1!.id)
    expect(rows[0]!.facts).toMatchObject({ unallocatedUsd: 125, openUsd: 125 })

    const [p] = await t.db.insert(schema.project).values({ code: 'BAA-1', codeHash: 'h-baa-1', displayName: 'BAA One', type: 'billable', regionId, costOwningUnitId: unitId }).returning({ id: schema.project.id })
    await t.client`UPDATE attribution_record SET project_id = ${p!.id}::uuid WHERE teammate_id = ${PERSON}::uuid AND cost_usd = 105`
    const after = await evaluateBaseAllowance(t.db, MAY)
    expect(after.cleared).toBe(1)
    expect((await conditions(PERSON))[0]!.open).toBe(false)
  })

  it('uses the figure Home uses, and exactly the allowance opens nothing while one cent over does', async () => {
    await spend(PERSON, '100.00', new Date('2026-05-10T10:00:00Z'))
    await evaluateBaseAllowance(t.db, MAY)
    expect(await conditions(PERSON)).toHaveLength(0)
    await spend(PERSON, '0.01', new Date('2026-05-10T11:00:00Z'))
    await evaluateBaseAllowance(t.db, MAY)
    const { unallocated } = await getUnallocatedSummary(t.db, PERSON, '2026-05-01T00:00:00.000Z', 100, MAY.toISOString(), null)
    const [c] = await conditions(PERSON)
    expect(c!.facts.unallocatedUsd).toBe(100.01)
    expect(c!.facts.unallocatedUsd).toBe(Number(unallocated.total_cost_usd))
  })

  it('an item the 80% rule opened clears by itself on the next run', async () => {
    await spend(PERSON, '85.00', new Date('2026-05-10T10:00:00Z'))
    await startRun(t.db)
    await reportCondition(
      t.db,
      'base-allowance',
      { key: `base-allowance:${PERSON}:2026-05`, teammateId: PERSON, regionId },
      { line: 'Your usage on no project is 85% of the $100.00 base allowance', href: '/?sort=project', month: '2026-05', unallocatedUsd: 85, allowanceUsd: 100, over: false },
    )
    expect((await conditions(PERSON))[0]!.open).toBe(true)
    expect(await evaluateBaseAllowance(t.db, MAY)).toMatchObject({ open: 0, cleared: 1, failed: 0 })
    expect((await conditions(PERSON))[0]!.open).toBe(false)
  })

  it('gives nothing to a person under the allowance, 80% of it included, and clears at the month end (the UTC month the server ships)', async () => {
    await spend(QUIET, '99.00', new Date('2026-05-10T10:00:00Z'))
    await spend(PERSON, '110.00', new Date('2026-05-10T10:00:00Z'))
    await evaluateBaseAllowance(t.db, MAY)
    expect(await conditions(QUIET)).toHaveLength(0)
    expect((await conditions(PERSON))[0]!.open).toBe(true)
    await evaluateBaseAllowance(t.db, JUNE)
    expect((await conditions(PERSON)).every((c) => !c.open)).toBe(true)
  })

  it('says at least when some of that usage has no price, which leaves the open figure a floor', async () => {
    await spend(PERSON, '105.009', new Date('2026-05-10T10:00:00Z'))
    await spend(PERSON, '0', new Date('2026-05-11T10:00:00Z'))
    await t.client`UPDATE attribution_record SET tool = 'codex', model = 'mystery-model', metadata = '{"cost_availability":"rate-unavailable"}'::jsonb
      WHERE teammate_id = ${PERSON}::uuid AND cost_usd = 0`
    await evaluateBaseAllowance(t.db, MAY)
    const [c] = await conditions(PERSON)
    expect(c!.facts).toMatchObject({ atLeast: true, openUsd: 105, unallocatedUsd: 105 })
    expect(String(c!.facts.line)).toMatch(/^At least \$105\.00 of your usage/)
  })

  it('does nothing when the allowance is 0', async () => {
    process.env.NUXT_BASE_ALLOWANCE_USD = '0'
    try {
      await spend(PERSON, '500.00', new Date('2026-05-10T10:00:00Z'))
      expect((await evaluateBaseAllowance(t.db, MAY)).open).toBe(0)
    } finally {
      process.env.NUXT_BASE_ALLOWANCE_USD = '100'
    }
  })

  it('runs inside the hourly budget-alert worker, with no worker of its own', async () => {
    await spend(PERSON, '110.00', new Date('2026-05-10T10:00:00Z'))
    const res = await runBudgetAlert(t.db, { now: MAY })
    expect(res.baseAllowance.open).toBeGreaterThanOrEqual(1)
    expect((await conditions(PERSON)).some((c) => c.open)).toBe(true)
  })
})
