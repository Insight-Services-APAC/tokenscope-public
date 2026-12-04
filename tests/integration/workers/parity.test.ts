// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { runBudgetAlert } from '../../../server/workers/budget-alert'
import { runVelocityWatch } from '../../../server/workers/velocity-watch'

let t: TestDb
let regionId: string
let buId: string
let rateCardId: string
let rateCardVersion: number

const NOW = new Date('2026-05-13T12:00:00Z')
const MONTH_START_ISO = '2026-05-01T00:00:00.000Z'

beforeAll(async () => {
  t = await startTestDb()

  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'parity', displayName: 'Parity Region' })
    .returning()
  regionId = region!.id

  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'parity.svc',
      code: 'parity-svc',
      displayName: 'Parity Services',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  buId = bu!.id

  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  rateCardId = rc!.id
  rateCardVersion = rc!.version
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

async function createTeammate(suffix: string): Promise<string> {
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-parity-${suffix}`,
      email: `${suffix}@parity.test`,
      displayName: `Parity ${suffix}`,
      regionId,
      orgUnitId: buId,
      signedInAt: new Date(),
    })
    .returning()
  return tm!.id
}

async function newAuditId(actorId: string): Promise<string> {
  const [e] = await t.db
    .insert(schema.auditEvent)
    .values({
      eventType: 'allocation-created',
      actorTeammateId: actorId,
      subjectKind: 'project',
      payload: { test: true },
    })
    .returning({ id: schema.auditEvent.id })
  return e!.id
}

async function createProjectWithAllocation(
  code: string,
  budgetUsd: string,
  ownerId: string,
): Promise<string> {
  const [p] = await t.db
    .insert(schema.project)
    .values({
      code,
      codeHash: `h-${code.toLowerCase()}`,
      displayName: `Project ${code}`,
      type: 'billable',
      regionId,
      costOwningUnitId: buId,
    })
    .returning({ id: schema.project.id })
  await t.db.insert(schema.allocation).values({
    scopeType: 'project',
    scopeId: p!.id,
    budgetUsd,
    effective: '[2026-05-01T00:00:00+00,2026-06-01T00:00:00+00)',
    allocationKind: 'baseline',
    auditEventId: await newAuditId(ownerId),
  })
  return p!.id
}

async function assignTeammate(projectId: string, teammateId: string): Promise<void> {
  await t.db.insert(schema.projectAssignment).values({
    projectId,
    teammateId,
    effective: '[2026-03-01T00:00:00+00,)',
    source: 'parity-test',
  })
}

async function emit(
  teammateId: string,
  projectId: string,
  costUsd: number,
  when: Date,
): Promise<void> {
  const sid = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: sid,
    principalOid: `oid-${teammateId}`,
    teammateId,
    projectCodeHash: `h-${sid.slice(0, 8)}`,
    rawProjectCode: 'PARITY',
    tool: 'claude-code',
    sessionTokenHash: `tok-${sid}`,
    tsStart: when,
    regionId,
    orgUnitId: buId,
    costOwningUnitId: buId,
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId: sid,
    teammateId,
    projectId,
    regionId,
    orgUnitId: buId,
    costOwningUnitId: buId,
    tool: 'claude-code',
    model: 'claude-opus-4-1',
    tokenType: 'output',
    tokens: 1_000n,
    costUsd: costUsd.toFixed(6),
    rateCardId,
    rateCardVersion,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: when,
  })
}

async function readApiUsedUsdForProject(
  teammateId: string,
  projectId: string,
): Promise<number> {
  const rows = await t.db.execute<{ cost_usd: string }>(
    sql`
      SELECT COALESCE(SUM(ar.cost_usd), 0)::text AS cost_usd
        FROM project p
        JOIN project_assignment pa ON pa.project_id = p.id
        LEFT JOIN attribution_record ar
          ON ar.project_id = p.id
         AND ar.teammate_id = ${teammateId}::uuid
         AND ar.ts_event >= ${MONTH_START_ISO}::timestamptz
       WHERE pa.teammate_id = ${teammateId}::uuid
         AND lower(pa.effective) <= ${MONTH_START_ISO}::timestamptz
         AND p.id = ${projectId}::uuid
       GROUP BY p.id
    `,
  )
  return rows.length > 0 ? Number(rows[0]!.cost_usd) : 0
}

describe('producer/read-API parity', () => {
  it('budget-alert: the over-budget condition\'s usedUsd matches the homepage SQL for the same project', async () => {
    const teammateId = await createTeammate('budget-parity')
    const projectId = await createProjectWithAllocation(
      'PARITY-BUDGET',
      '100.00',
      teammateId,
    )
    await assignTeammate(projectId, teammateId)
    await emit(teammateId, projectId, 60, new Date('2026-05-05T10:00:00Z'))
    await emit(teammateId, projectId, 47.25, new Date('2026-05-09T10:00:00Z'))
    await emit(teammateId, projectId, 42.75, new Date('2026-05-12T10:00:00Z'))

    const result = await runBudgetAlert(t.db, { now: NOW })
    expect(result.alertsDispatched).toBeGreaterThanOrEqual(1)

    const conditions = await t.client<
      { facts: { usedUsd: number; capUsd: number; project: string } }[]
    >`
      SELECT facts FROM alert_condition
       WHERE project_id = ${projectId}::uuid
         AND kind = 'over-budget'
         AND cleared_at IS NULL
    `
    expect(conditions.length).toBe(1)
    const inboxUsed = conditions[0]!.facts.usedUsd
    const readApiUsed = await readApiUsedUsdForProject(teammateId, projectId)

    expect(Math.abs(inboxUsed - readApiUsed)).toBeLessThanOrEqual(0.01)
    expect(inboxUsed).toBe(150)
    expect(readApiUsed).toBe(150)
  })

  it('velocity-watch: inbox body.currentUsd matches the SUM of the current ISO week', async () => {
    const teammateId = await createTeammate('velocity-parity')
    const projectId = await createProjectWithAllocation(
      'PARITY-VELOCITY',
      '10000.00',
      teammateId,
    )
    await assignTeammate(projectId, teammateId)

    const currentWeekStart = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = addDaysUtc(addWeeksUtc(currentWeekStart, -i), 2)
      await emit(teammateId, projectId, 100, midWeek)
    }
    await emit(teammateId, projectId, 50, addDaysUtc(currentWeekStart, 0))
    await emit(teammateId, projectId, 45, addDaysUtc(currentWeekStart, 1))
    await emit(teammateId, projectId, 50, addDaysUtc(currentWeekStart, 2))

    const result = await runVelocityWatch(t.db, { now: NOW })
    expect(result.alertsDispatched).toBeGreaterThanOrEqual(1)

    const inbox = await t.client<
      { body: { currentUsd: number; meanUsd: number; weeklySeries: number[] } }[]
    >`
      SELECT body::jsonb AS body FROM inbox_item
       WHERE recipient_teammate_id = ${teammateId}::uuid
         AND category = 'velocity-warning'
       LIMIT 1
    `
    expect(inbox.length).toBe(1)
    const inboxCurrent = inbox[0]!.body.currentUsd

    const weekStartIso = currentWeekStart.toISOString()
    const nextWeekIso = addWeeksUtc(currentWeekStart, 1).toISOString()
    const rows = await t.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total
        FROM attribution_record
       WHERE teammate_id = ${teammateId}::uuid
         AND ts_event >= ${weekStartIso}::timestamptz
         AND ts_event <  ${nextWeekIso}::timestamptz
    `)
    const directCurrent = Number(rows[0]!.total)

    expect(Math.abs(inboxCurrent - directCurrent)).toBeLessThanOrEqual(0.01)
    expect(inboxCurrent).toBe(145)
    expect(directCurrent).toBe(145)
  })
})

function isoWeekStartUtc(d: Date): Date {
  const day = d.getUTCDay()
  const offset = (day + 6) % 7
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset),
  )
}

function addWeeksUtc(d: Date, weeks: number): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 7 * weeks),
  )
}

function addDaysUtc(d: Date, days: number): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, 12, 0, 0, 0),
  )
}
