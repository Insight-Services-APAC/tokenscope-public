// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { runVelocityWatch } from '../../../server/workers/velocity-watch'

let t: TestDb
const NOW = new Date(Date.UTC(2026, 5, 17, 12, 0, 0))

let regionId: string
let buId: string
let projectId: string
let rateCardId: string
let rateCardVersion: number

beforeAll(async () => {
  t = await startTestDb()

  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'vw', displayName: 'Velocity Watch Region' })
    .returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'vw.svc',
      code: 'vw-svc',
      displayName: 'VW Services',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  buId = bu!.id
  const [proj] = await t.db
    .insert(schema.project)
    .values({
      code: 'VW-1',
      codeHash: 'h-vw-1',
      displayName: 'Velocity Watch Project',
      type: 'billable',
      regionId,
      costOwningUnitId: buId,
    })
    .returning()
  projectId = proj!.id

  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  rateCardId = rc!.id
  rateCardVersion = rc!.version
}, 90_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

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

async function createTeammate(
  suffix: string,
  scope?: { regionId: string; orgUnitId: string },
): Promise<string> {
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-vw-${suffix}`,
      email: `${suffix}@vw.test`,
      displayName: `VW ${suffix}`,
      regionId: scope?.regionId ?? regionId,
      orgUnitId: scope?.orgUnitId ?? buId,
    })
    .returning()
  return tm!.id
}

async function emit(
  teammateId: string,
  when: Date,
  costUsd: number,
  identityState?: string,
): Promise<void> {
  const sid = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: sid,
    principalOid: `oid-${teammateId}`,
    teammateId,
    projectCodeHash: 'h-vw-1',
    rawProjectCode: 'VW-1',
    tool: 'claude-code',
    sessionTokenHash: 'tok-vw-' + sid,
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
    tokens: BigInt(1000),
    costUsd: costUsd.toFixed(6),
    rateCardId,
    rateCardVersion,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    identityState,
    tsEvent: when,
  })
}

async function emitCopilot(teammateId: string, when: Date, costUsd: number): Promise<void> {
  await t.db.insert(schema.unaccountedUsage).values({
    teammateId,
    regionId,
    orgUnitId: buId,
    projectId,
    day: when.toISOString().slice(0, 10),
    tool: 'copilot-cli',
    costUsd: costUsd.toFixed(6),
    tokens: 0n,
  })
}

async function emitIngestOnly(teammateId: string, when: Date, costUsd: number): Promise<void> {
  await t.db.insert(schema.actualSpend).values({
    teammateId,
    date: when.toISOString().slice(0, 10),
    tool: 'claude-ai',
    inputTokens: 0n,
    outputTokens: 0n,
    costUsd: costUsd.toFixed(6),
    source: 'anthropic-analytics-api',
  })
}

describe('runVelocityWatch', () => {
  it('dispatches a velocity-warning when current week is >25% over 4-week mean', async () => {
    const teammateId = await createTeammate('happy')
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const when = addWeeksUtc(currentWeek, -i)
      const midWeek = new Date(when.getTime() + 2 * 24 * 60 * 60 * 1000)
      await emit(teammateId, midWeek, 100)
    }
    const currentMid = new Date(currentWeek.getTime() + 2 * 24 * 60 * 60 * 1000)
    await emit(teammateId, currentMid, 145)

    const result = await runVelocityWatch(t.db, { now: NOW })
    expect(result.alertsDispatched).toBe(1)
    expect(result.skippedExisting).toBe(0)

    const rows = await t.client<{
      subject: string
      category: string
      severity: string
      body: {
        weeklySeries?: number[]
        meanUsd?: number
        currentUsd?: number
        deltaPct?: number
      }
      related_entity_kind: string | null
      related_entity_id: string | null
    }[]>`
      SELECT subject, category, severity,
             body::jsonb AS body,
             related_entity_kind,
             related_entity_id::text AS related_entity_id
      FROM inbox_item
      WHERE recipient_teammate_id = ${teammateId}::uuid
        AND category = 'velocity-warning'
    `
    expect(rows.length).toBe(1)
    const item = rows[0]!
    expect(item.category).toBe('velocity-warning')
    expect(item.related_entity_kind).toBe('teammate')
    expect(item.related_entity_id).toBe(teammateId)
    expect(Array.isArray(item.body.weeklySeries)).toBe(true)
    expect(item.body.weeklySeries!.length).toBe(5)
    expect(item.body.currentUsd).toBeCloseTo(145, 2)
    expect(item.body.meanUsd).toBeCloseTo(100, 2)
    expect(item.body.deltaPct).toBeCloseTo(0.45, 2)
    expect(item.subject).toContain('45% more this week')
    expect(item.subject).toBe('You spent 45% more this week than in a typical week')
    const conds = await t.client<{ subject_key: string; teammate_id: string }[]>`
      SELECT subject_key, teammate_id::text AS teammate_id FROM alert_condition
       WHERE kind = 'velocity-warning' AND teammate_id = ${teammateId}::uuid AND cleared_at IS NULL`
    expect(conds.map((c) => c.subject_key)).toEqual([
      `teammate-week:${teammateId}:${currentWeek.toISOString().slice(0, 10)}`,
    ])
  })

  it('does not dispatch when current week is only 10% above mean', async () => {
    const teammateId = await createTeammate('below')
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(addWeeksUtc(currentWeek, -i).getTime() + 2 * 86_400_000)
      await emit(teammateId, midWeek, 100)
    }
    await emit(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 110)

    await runVelocityWatch(t.db, { now: NOW })

    const rows = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM inbox_item
      WHERE recipient_teammate_id = ${teammateId}::uuid
        AND category = 'velocity-warning'
    `
    expect(rows.length).toBe(0)
  })

  it('does not dispatch when teammate has fewer than 4 prior weeks of data', async () => {
    const teammateId = await createTeammate('thin')
    const currentWeek = isoWeekStartUtc(NOW)
    for (const i of [2, 1]) {
      const midWeek = new Date(addWeeksUtc(currentWeek, -i).getTime() + 2 * 86_400_000)
      await emit(teammateId, midWeek, 100)
    }
    await emit(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 500)

    await runVelocityWatch(t.db, { now: NOW })

    const rows = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM inbox_item
      WHERE recipient_teammate_id = ${teammateId}::uuid
        AND category = 'velocity-warning'
    `
    expect(rows.length).toBe(0)
  })

  it('is idempotent: a second run within the same week skips the existing item', async () => {
    const teammateId = await createTeammate('idem')
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(addWeeksUtc(currentWeek, -i).getTime() + 2 * 86_400_000)
      await emit(teammateId, midWeek, 100)
    }
    await emit(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 145)

    const items = async () =>
      t.client<{ id: string; ack_state: string }[]>`
        SELECT id::text AS id, ack_state FROM inbox_item
        WHERE recipient_teammate_id = ${teammateId}::uuid
          AND category = 'velocity-warning'
      `
    const openConds = async () =>
      t.client<{ id: string }[]>`
        SELECT id::text AS id FROM alert_condition
         WHERE kind = 'velocity-warning' AND teammate_id = ${teammateId}::uuid AND cleared_at IS NULL`

    await runVelocityWatch(t.db, { now: NOW })
    expect(await items()).toHaveLength(1)
    const [firstCond] = await openConds()

    const second = await runVelocityWatch(t.db, { now: NOW })
    expect(second.skippedExisting).toBeGreaterThanOrEqual(1)
    expect(await items()).toHaveLength(1)
    expect((await openConds()).map((c) => c.id)).toEqual([firstCond!.id])

    await t.client`
      UPDATE inbox_item SET ack_state = 'resolved', ack_at = now()
       WHERE recipient_teammate_id = ${teammateId}::uuid AND category = 'velocity-warning'`
    await runVelocityWatch(t.db, { now: NOW })
    const afterClose = await items()
    expect(afterClose).toHaveLength(1)
    expect(afterClose[0]!.ack_state).toBe('resolved')

    await emit(teammateId, new Date(addWeeksUtc(currentWeek, -1).getTime() + 3 * 86_400_000), 400)
    const recovered = await runVelocityWatch(t.db, { now: NOW })
    expect(recovered.cleared).toBeGreaterThanOrEqual(1)
    expect(await openConds()).toHaveLength(0)
  })

  it('excludes PROVISIONAL usage from the velocity signal (no manager page)', async () => {
    const provId = await createTeammate('provisional')
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(addWeeksUtc(currentWeek, -i).getTime() + 2 * 86_400_000)
      await emit(provId, midWeek, 100)
    }
    await emit(provId, new Date(currentWeek.getTime() + 2 * 86_400_000), 245, 'provisional')

    const confId = await createTeammate('confirmed')
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(addWeeksUtc(currentWeek, -i).getTime() + 2 * 86_400_000)
      await emit(confId, midWeek, 100)
    }
    await emit(confId, new Date(currentWeek.getTime() + 2 * 86_400_000), 245, 'confirmed')

    await runVelocityWatch(t.db, { now: NOW })

    const prov = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM inbox_item
      WHERE recipient_teammate_id = ${provId}::uuid AND category = 'velocity-warning'
    `
    expect(prov.length).toBe(0)
    const conf = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM inbox_item
      WHERE recipient_teammate_id = ${confId}::uuid AND category = 'velocity-warning'
    `
    expect(conf.length).toBe(1)
  })

  it('a region override of the spike-threshold dial fires below the platform bar', async () => {
    const [r2] = await t.db
      .insert(schema.region)
      .values({ code: 'vw2', displayName: 'VW Override Region' })
      .returning()
    const [bu2] = await t.db
      .insert(schema.orgUnit)
      .values({
        regionId: r2!.id,
        path: 'vw2.svc',
        code: 'vw2-svc',
        displayName: 'VW2 Services',
        unitType: 'bu',
        isCostOwningUnit: true,
      })
      .returning()
    await t.db.insert(schema.governanceSetting).values({
      key: 'velocity.spike_threshold',
      scopeType: 'region',
      scopeId: r2!.id,
      valueNumeric: '0.05',
    })

    const teammateId = await createTeammate('dialled', { regionId: r2!.id, orgUnitId: bu2!.id })
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(addWeeksUtc(currentWeek, -i).getTime() + 2 * 86_400_000)
      await emit(teammateId, midWeek, 100)
    }
    await emit(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 110)

    await runVelocityWatch(t.db, { now: NOW })

    const rows = await t.client<{ subject: string; body: { deltaPct?: number } }[]>`
      SELECT subject, body::jsonb AS body FROM inbox_item
      WHERE recipient_teammate_id = ${teammateId}::uuid
        AND category = 'velocity-warning'
    `
    expect(rows.length).toBe(1)
    expect(rows[0]!.body.deltaPct).toBeCloseTo(0.1, 2)
  })

  it('SCHEDULE: fires on the end-of-week clock it is actually cronned at (Sun 23:50)', async () => {
    const teammateId = await createTeammate('sunday-night')
    const sundayNight = new Date(Date.UTC(2026, 5, 21, 23, 50, 0))
    const currentWeek = isoWeekStartUtc(sundayNight)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(currentWeek.getTime() - i * 7 * 86_400_000 + 2 * 86_400_000)
      await emit(teammateId, midWeek, 100)
    }
    await emit(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 145)

    const res = await runVelocityWatch(t.db, { now: sundayNight })
    expect(res.alertsDispatched).toBeGreaterThanOrEqual(1)
    const rows = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM inbox_item
       WHERE category = 'velocity-warning' AND recipient_teammate_id = ${teammateId}::uuid`
    expect(Number(rows[0]!.c)).toBeGreaterThanOrEqual(1)
  })

  it('COPILOT-ONLY teammate is scanned and can spike (was invisible before)', async () => {
    const teammateId = await createTeammate('copilot-only')
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(currentWeek.getTime() - i * 7 * 86_400_000 + 2 * 86_400_000)
      await emitCopilot(teammateId, midWeek, 100)
    }
    await emitCopilot(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 145)

    const res = await runVelocityWatch(t.db, { now: NOW })
    expect(res.alertsDispatched).toBeGreaterThanOrEqual(1)
    const rows = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM inbox_item
       WHERE category = 'velocity-warning' AND recipient_teammate_id = ${teammateId}::uuid`
    expect(Number(rows[0]!.c)).toBeGreaterThanOrEqual(1)
  })

  it('a claude->copilot TOOL SWITCH is not read as a velocity drop', async () => {
    const teammateId = await createTeammate('switcher')
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(currentWeek.getTime() - i * 7 * 86_400_000 + 2 * 86_400_000)
      await emit(teammateId, midWeek, 100)
    }
    await emitCopilot(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 100)

    await runVelocityWatch(t.db, { now: NOW })
    const rows = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM inbox_item
       WHERE category = 'velocity-warning' AND recipient_teammate_id = ${teammateId}::uuid`
    expect(Number(rows[0]!.c)).toBe(0)
  })

  it('an INGEST-ONLY-only teammate (non-Code Claude surfaces) is scanned and can spike (mig 0101, A3 — untaggable provider-only spend is velocity-eligible)', async () => {
    const teammateId = await createTeammate('ingest-only')
    const currentWeek = isoWeekStartUtc(NOW)
    for (let i = 4; i >= 1; i--) {
      const midWeek = new Date(currentWeek.getTime() - i * 7 * 86_400_000 + 2 * 86_400_000)
      await emitIngestOnly(teammateId, midWeek, 100)
    }
    await emitIngestOnly(teammateId, new Date(currentWeek.getTime() + 2 * 86_400_000), 145)

    const res = await runVelocityWatch(t.db, { now: NOW })
    expect(res.alertsDispatched).toBeGreaterThanOrEqual(1)
    const rows = await t.client<{ c: string }[]>`
      SELECT COUNT(*)::text AS c FROM inbox_item
       WHERE category = 'velocity-warning' AND recipient_teammate_id = ${teammateId}::uuid`
    expect(Number(rows[0]!.c)).toBeGreaterThanOrEqual(1)
  })

})

