// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runConnectorHealth } from '../../../server/workers/connector-health'
import * as schema from '../../../drizzle/schema'
import { countsForViewer } from '../../../server/alerts'
import { withRlsContext, type RlsContext } from '../../../server/db/rls'

let t: TestDb
let lenaId: string
let projId: string
let platformAdminId: string

beforeAll(async () => {
  t = await startTestDb()

  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'apac-c', displayName: 'APAC' })
    .returning()
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId: region!.id,
      path: 'apac.c',
      code: 'c-bu',
      displayName: 'Connector BU',
      unitType: 'bu',
    })
    .returning()
  const [lena] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'oid-lena-c',
      email: 'lena.park@example.com',
      role: 'admin',
      regionId: region!.id,
      orgUnitId: bu!.id,
    })
    .returning()
  const [proj] = await t.db
    .insert(schema.project)
    .values({
      code: 'CH-1',
      codeHash: 'h-ch-1',
      displayName: 'Connector Health Test',
      type: 'billable',
      regionId: region!.id,
      costOwningUnitId: bu!.id,
    })
    .returning()

  const [pa] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'oid-pa-c',
      email: 'platform.admin@example.com',
      role: 'platform-admin',
      regionId: region!.id,
      orgUnitId: bu!.id,
    })
    .returning()

  lenaId = lena!.id
  projId = proj!.id
  platformAdminId = pa!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

// why(invariant): a run's start is kept to the millisecond, so a run in the same millisecond as the last sighting clears nothing; real runs are minutes apart.
async function nextRun() {
  await new Promise((resolve) => setTimeout(resolve, 2))
  return runConnectorHealth(t.db)
}

async function clearInbox(): Promise<void> {
  await t.client.unsafe(`DELETE FROM inbox_item`)
  await t.client.unsafe(`DELETE FROM alert_condition WHERE kind IN ('sync-conflict', 'connector-health')`)
}

async function clearSyncConflicts(): Promise<void> {
  await t.client.unsafe(`DELETE FROM sync_conflict`)
}

async function openConditions(kind: string) {
  return t.client<{ subject_key: string; region_id: string | null; project_id: string | null; facts: Record<string, unknown> }[]>`
    SELECT subject_key, region_id::text AS region_id, project_id::text AS project_id, facts
      FROM alert_condition WHERE kind = ${kind} AND cleared_at IS NULL ORDER BY opened_at`
}

async function countsFor(teammateId: string, role: RlsContext['userRole']) {
  return withRlsContext(t.db, { userTeammateId: teammateId, userRole: role, userRegionId: '', userOrgPath: '' }, (tx) =>
    countsForViewer(tx),
  )
}

async function inboxItems(category: string): Promise<number> {
  const [r] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = ${category}`
  return Number(r!.n)
}

describe('runConnectorHealth (sync-conflict producer)', () => {
  it('a pending conflict is one condition with the facts, counted for the region admin and the platform admin', async () => {
    await clearInbox()
    await clearSyncConflicts()

    await t.db.insert(schema.syncConflict).values({
      connectorId: 'Pathway · APAC',
      targetTable: 'project',
      targetPk: projId,
      manualRowSnapshot: { costOwningUnit: 'MED · Retail risk' },
      syncRowPayload: { costOwningUnit: 'MED · Risk Analytics' },
      resolution: 'pending',
    })

    const result = await nextRun()
    expect(result.pendingConflictsScanned).toBe(1)
    expect(result.alertsDispatched).toBe(1)
    expect(result.skippedExisting).toBe(0)

    const rows = await openConditions('sync-conflict')
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.project_id).toBe(projId)
    expect(row.facts.line).toContain('Pathway · APAC')
    expect(row.facts.line).toContain('Connector Health Test')
    expect(row.facts.field).toBe('Cost owning unit')
    expect(row.facts.manual).toBe('MED · Retail risk')
    expect(row.facts.sync).toBe('MED · Risk Analytics')
    expect(row.facts.source).toBe('Pathway · APAC')
    expect(typeof row.facts.sync_conflict_id).toBe('string')

    expect((await countsFor(lenaId, 'admin'))['admin-reconciliation']).toBe(1)
    expect((await countsFor(platformAdminId, 'global-finops'))['admin-reconciliation']).toBe(1)
    expect(await inboxItems('sync-conflict')).toBe(0)
  })

  it('skips resolved rows (resolution != pending), and a conflict resolved since the last run clears', async () => {
    await clearInbox()
    await clearSyncConflicts()

    const [c] = await t.db.insert(schema.syncConflict).values({
      connectorId: 'Pathway · APAC',
      targetTable: 'project',
      targetPk: projId,
      manualRowSnapshot: { costOwningUnit: 'A' },
      syncRowPayload: { costOwningUnit: 'B' },
      resolution: 'pending',
    }).returning()
    await nextRun()
    expect(await openConditions('sync-conflict')).toHaveLength(1)

    await t.client`UPDATE sync_conflict SET resolution = 'accepted' WHERE id = ${c!.id}::uuid`
    const result = await nextRun()
    expect(result.pendingConflictsScanned).toBe(0)
    expect(result.alertsDispatched).toBe(0)
    expect(await openConditions('sync-conflict')).toHaveLength(0)
    expect((await countsFor(lenaId, 'admin'))['admin-reconciliation']).toBeUndefined()
  })

  it('is idempotent: a second run keeps the same one condition', async () => {
    await clearInbox()
    await clearSyncConflicts()

    await t.db.insert(schema.syncConflict).values({
      connectorId: 'Pathway · APAC',
      targetTable: 'project',
      targetPk: projId,
      manualRowSnapshot: { costOwningUnit: 'A' },
      syncRowPayload: { costOwningUnit: 'B' },
      resolution: 'pending',
    })

    const first = await nextRun()
    expect(first.alertsDispatched).toBe(1)

    const second = await nextRun()
    expect(second.alertsDispatched).toBe(0)
    expect(second.skippedExisting).toBe(1)
    expect(await openConditions('sync-conflict')).toHaveLength(1)
    expect((await countsFor(lenaId, 'admin'))['admin-reconciliation']).toBe(1)
  })

  it('one condition per pending conflict, and every one is counted (no per-run cap)', async () => {
    await clearInbox()
    await clearSyncConflicts()

    const [proj2] = await t.db
      .insert(schema.project)
      .values({
        code: 'CH-2',
        codeHash: 'h-ch-2',
        displayName: 'Connector Health Test 2',
        type: 'billable',
        regionId: (
          await t.client<{ id: string }[]>`SELECT region_id::text AS id FROM project WHERE id = ${projId}::uuid`
        )[0]!.id,
        costOwningUnitId: (
          await t.client<{ id: string }[]>`SELECT cost_owning_unit_id::text AS id FROM project WHERE id = ${projId}::uuid`
        )[0]!.id,
      })
      .returning()

    await t.db.insert(schema.syncConflict).values([
      {
        connectorId: 'Pathway · APAC',
        targetTable: 'project',
        targetPk: projId,
        manualRowSnapshot: { costOwningUnit: 'A' },
        syncRowPayload: { costOwningUnit: 'B' },
        resolution: 'pending',
      },
      {
        connectorId: 'Workday',
        targetTable: 'project',
        targetPk: proj2!.id,
        manualRowSnapshot: { displayName: 'Old' },
        syncRowPayload: { displayName: 'New' },
        resolution: 'pending',
      },
    ])
    await t.client`
      INSERT INTO sync_conflict (connector_id, target_table, target_pk, manual_row_snapshot, sync_row_payload, resolution)
      SELECT 'Bulk', 'teammate', gen_random_uuid(), '{"a":1}'::jsonb, '{"a":2}'::jsonb, 'pending' FROM generate_series(1, 250)`

    const result = await nextRun()
    expect(result.pendingConflictsScanned).toBe(252)
    expect(result.alertsDispatched).toBe(252)

    const lines = (await openConditions('sync-conflict')).map((r) => String(r.facts.line))
    expect(lines.some((l) => l.includes('Pathway · APAC'))).toBe(true)
    expect(lines.some((l) => l.includes('Workday'))).toBe(true)
    expect((await countsFor(lenaId, 'admin'))['admin-reconciliation']).toBe(2)
    expect((await countsFor(platformAdminId, 'global-finops'))['admin-reconciliation']).toBe(252)
  })
})

describe('runConnectorHealth (owed-bill aging alert, mig 0066)', () => {
  async function clearPending(): Promise<void> {
    await t.client.unsafe(`DELETE FROM pending_placement`)
  }

  async function seedPending(
    email: string,
    ageDays: number,
    placed: boolean,
  ): Promise<void> {
    const placedAt = placed ? new Date().toISOString() : null
    await t.client`
      INSERT INTO pending_placement
        (provider, actual_source, identity_email, tool, date, cost_usd, first_seen_at, placed_at)
      VALUES ('anthropic', 'anthropic-analytics-api:o1', lower(${email}), 'claude-code',
              '2026-06-01'::date, 1.0,
              now() - (${ageDays} * INTERVAL '1 day'),
              ${placedAt}::timestamptz)`
  }

  it('ONE condition for the deployment when an owed bill ages past the grace, counted for platform admins only', async () => {
    await clearInbox()
    await clearSyncConflicts()
    await clearPending()
    await seedPending('aged@example.com', 10, false)

    const result = await nextRun()
    expect(result.agedOwedBills).toBe(1)

    const rows = await openConditions('connector-health')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.facts.line).toContain('owed bill')
    expect(rows[0]!.facts.aged_owed_bills).toBe(true)
    expect(rows[0]!.facts.count).toBe(1)
    expect(rows[0]!.facts.grace_days).toBe(7)
    expect((await countsFor(platformAdminId, 'global-finops'))['admin-reconciliation']).toBe(1)
    expect((await countsFor(lenaId, 'admin'))['admin-reconciliation']).toBeUndefined()
    expect(await inboxItems('connector-health')).toBe(0)
  })

  it('does not count recent un-placed or old-but-placed rows', async () => {
    await clearInbox()
    await clearPending()
    await seedPending('recent@example.com', 2, false)
    await seedPending('placed-old@example.com', 30, true)

    const result = await nextRun()
    expect(result.agedOwedBills).toBe(0)
    expect(await openConditions('connector-health')).toHaveLength(0)
  })

  it('is idempotent while aged, and clears once nothing is past the grace', async () => {
    await clearInbox()
    await clearPending()
    await seedPending('aged2@example.com', 14, false)

    const first = await nextRun()
    expect(first.agedOwedBills).toBe(1)
    const second = await nextRun()
    expect(second.agedOwedBills).toBe(1)
    expect(await openConditions('connector-health')).toHaveLength(1)

    await t.client`UPDATE pending_placement SET placed_at = now()`
    await nextRun()
    expect(await openConditions('connector-health')).toHaveLength(0)
  })
})
