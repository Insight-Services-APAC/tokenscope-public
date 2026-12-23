// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  closeReportingSnapshot,
  getReportingSnapshot,
  reportingSnapshotDelta,
  ReportingSnapshotError,
} from '../../../server/governance/reporting-snapshot'
import { recomputeGovernanceVerdicts } from '../../../server/governance/recompute'
import { activateGovernanceCutover, preflightGovernanceCutover } from '../../../server/governance/cutover'

let t: TestDb
let regionId = ''
let ouId = ''
let actorId = ''
let teammateId = ''
let orgId = ''
let orgExternalId = ''

const MONTH = '2026-04'
const PERIOD_DATE = '2026-04-15'

beforeAll(async () => {
  t = await startTestDb()
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('rs', 'RS') RETURNING id::text AS id`
  ;[{ id: ouId }] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'rs'::ltree, 'rs', 'RS BU', 'bu', true) RETURNING id::text AS id`
  ;[{ id: actorId }] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-rs-actor', 'rs-actor@x.test', 'Actor', ${regionId}::uuid, ${ouId}::uuid, true)
    RETURNING id::text AS id`
  ;[{ id: teammateId }] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-rs-tm', 'rs-tm@x.test', 'TM', ${regionId}::uuid, ${ouId}::uuid, true)
    RETURNING id::text AS id`
  orgExternalId = `rs-org-${randomUUID()}`
  const [org] = await t.db
    .insert(schema.providerOrg)
    .values({
      provider: 'anthropic',
      externalOrgId: orgExternalId,
      displayName: 'RS Org',
      reconciliationMode: 'reconciled',
      billing: 'billed',
    })
    .returning()
  orgId = org!.id

  await t.db.transaction((tx) => preflightGovernanceCutover(tx, { actorTeammateId: actorId }))
  await t.db.transaction((tx) => activateGovernanceCutover(tx, { actorTeammateId: actorId }))
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM reporting_snapshot`
  await t.client`DELETE FROM actual_spend`
  seedSeq = 0
})

let seedSeq = 0
async function seedSpend(costUsd: string, exempt = false): Promise<string> {
  const [row] = await t.db
    .insert(schema.actualSpend)
    .values({
      teammateId,
      date: PERIOD_DATE,
      tool: `claude-code-${++seedSeq}`,
      inputTokens: 100n,
      outputTokens: 50n,
      costUsd,
      source: `anthropic-analytics-api:${orgExternalId}`,
      providerOrgId: orgId,
      chargebackExempt: exempt,
      governanceVerdictSource: 'governance:billed',
    })
    .returning()
  return row!.id
}

const close = () =>
  t.db.transaction((tx) => closeReportingSnapshot(tx, { periodMonth: MONTH, actorTeammateId: actorId }))

describe('recording a month', () => {
  it('records what the month reads, and who recorded it', async () => {
    await seedSpend('10.000000')
    await seedSpend('4.000000', true)

    const { snapshot } = await close()

    expect(snapshot.periodMonth).toBe('2026-04-01')
    expect(snapshot.closedBy).toBe(actorId)
    expect(snapshot.chargeableUsd).toBeCloseTo(10, 2)
    expect(snapshot.exemptUsd).toBeCloseTo(4, 2)
    expect(snapshot.basis).toBe('project-homed')
  })

  it('the per-unit charges add up to the header chargeable total', async () => {
    await seedSpend('10.000000')
    await seedSpend('4.000000', true)

    const { snapshot } = await close()

    const [row] = await t.client<{ units_recorded: boolean; units: string }[]>`
      SELECT s.units_recorded,
             (SELECT COALESCE(SUM(c.charge_usd), 0)::text FROM reporting_snapshot_charge c
               WHERE c.period_month = s.period_month AND (c.tool <> 'copilot-unclassified' OR c.tool IS NULL)) AS units
        FROM reporting_snapshot s WHERE s.period_month = ${MONTH + '-01'}::date`
    expect(row!.units_recorded).toBe(true)
    expect(Number(row!.units)).toBeCloseTo(snapshot.chargeableUsd!, 6)
    expect(Number(row!.units)).toBeCloseTo(10, 2)
  })

  it('a month with no spend still gets its header, with no per-unit rows', async () => {
    const { snapshot } = await close()

    expect(snapshot.chargeableUsd).toBe(0)
    const [row] = await t.client<{ units_recorded: boolean; n: number }[]>`
      SELECT s.units_recorded, (SELECT COUNT(*)::int FROM reporting_snapshot_charge c WHERE c.period_month = s.period_month) AS n
        FROM reporting_snapshot s WHERE s.period_month = ${MONTH + '-01'}::date`
    expect(row).toEqual({ units_recorded: true, n: 0 })
  })

  it('refuses to record the same month twice — that would overwrite the record', async () => {
    await seedSpend('10.000000')
    await close()
    await expect(close()).rejects.toBeInstanceOf(ReportingSnapshotError)
  })

  it('a month with no snapshot reads as null — absence is not a state', async () => {
    expect(await getReportingSnapshot(t.db, MONTH)).toBeNull()
  })
})

describe('a recorded month is not locked', () => {
  it('THE BILL STILL LANDS — new spend can be written after the month is recorded', async () => {
    await seedSpend('10.000000')
    await close()

    await expect(seedSpend('7.500000')).resolves.toBeTruthy()

    const [{ n }] = await t.client<{ n: string }[]>`
      SELECT round(SUM(cost_usd), 2)::text AS n FROM actual_spend`
    expect(Number(n)).toBeCloseTo(17.5, 2)
  })

  it('an existing row can be amended and deleted after the month is recorded', async () => {
    const id = await seedSpend('10.000000')
    await close()
    await t.client`UPDATE actual_spend SET cost_usd = 12.5 WHERE id = ${id}::uuid`
    await t.client`DELETE FROM actual_spend WHERE id = ${id}::uuid`
    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM actual_spend`
    expect(n).toBe('0')
  })

  it('governance recompute reaches a recorded month', async () => {
    await seedSpend('10.000000')
    await close()

    const r = await t.db.transaction((tx) =>
      recomputeGovernanceVerdicts(tx, { periodMonth: '2026-04-01' }),
    )

    expect(r.scanned).toBeGreaterThan(0)
  })
})

describe('the delta', () => {
  it('reports a chargeable movement against what was recorded', async () => {
    await seedSpend('10.000000')
    await close()
    await seedSpend('5.000000')

    const d = (await reportingSnapshotDelta(t.db, MONTH))!
    expect(d.chargeableUnchanged).toBe(false)
    expect(d.snapshot.chargeableUsd).toBeCloseTo(10, 2)
    expect(d.current.chargeableUsd).toBeCloseTo(15, 2)
    expect(d.deltaUsd!.chargeable).toBeCloseTo(5, 2)
    expect(d.snapshot).not.toHaveProperty('chargeableIncomplete')
  })

  it('a verdict flip shows up even though neither total moved on its own', async () => {
    const id = await seedSpend('10.000000')
    await close()
    await t.client`UPDATE actual_spend SET chargeback_exempt = true WHERE id = ${id}::uuid`

    const d = (await reportingSnapshotDelta(t.db, MONTH))!
    expect(d.chargeableUnchanged).toBe(false)
    expect(d.deltaUsd!.chargeable).toBeCloseTo(-10, 2)
    expect(d.deltaUsd!.exempt).toBeCloseTo(10, 2)
  })

  it('a month that has not moved says so', async () => {
    await seedSpend('10.000000')
    await close()
    const d = (await reportingSnapshotDelta(t.db, MONTH))!
    expect(d.chargeableUnchanged).toBe(true)
    expect(d.deltaUsd!.chargeable).toBeCloseTo(0, 2)
  })

  it('REFUSES to subtract across a basis change, and says why', async () => {
    await seedSpend('10.000000')
    await close()

    const d = (await reportingSnapshotDelta(t.db, MONTH, { currentBasis: 'person-placed' }))!
    expect(d.incomparableReason).toBe('basis-changed')
    expect(d.deltaUsd).toBeNull()
    expect(d.snapshot.chargeableUsd).toBeCloseTo(10, 2)
    expect(d.current.chargeableUsd).toBeCloseTo(10, 2)
  })

  it('a LEGACY month reports its figures as absent, not as zero', async () => {
    await seedSpend('10.000000')
    await close()
    await t.client`UPDATE reporting_snapshot SET snapshot_version = 0 WHERE period_month = '2026-04-01'::date`

    const d = (await reportingSnapshotDelta(t.db, MONTH))!
    expect(d.snapshotVersion).toBe(0)
    expect(d.incomparableReason).toBe('version-changed')
    expect(d.deltaUsd).toBeNull()
    expect(d.current.chargeableUsd).toBeCloseTo(10, 2)
  })

  it('a month with no snapshot has no delta', async () => {
    expect(await reportingSnapshotDelta(t.db, MONTH)).toBeNull()
  })
})
