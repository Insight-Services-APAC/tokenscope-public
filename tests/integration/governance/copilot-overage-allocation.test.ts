// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  persistCopilotOverageAllocation,
} from '../../../server/governance/copilot-overage-allocation'
import { closeReportingSnapshot } from '../../../server/governance/reporting-snapshot'

let t: TestDb
let regionId: string
let couA: string
let couB: string
let couC: string
let financeActorId: string
const ENT = 'ca-ent'
const MONTH = '2026-06-01'

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ca-r', displayName: 'CA R' }).returning()
  regionId = r!.id
  const mkCou = async (code: string) => {
    const [ou] = await t.db
      .insert(schema.orgUnit)
      .values({ regionId, path: `ca.${code}`, code, displayName: code, unitType: 'bu', isCostOwningUnit: true })
      .returning()
    return ou!.id
  }
  couA = await mkCou('ca-a')
  couB = await mkCou('ca-b')
  couC = await mkCou('ca-c')
  const [actor] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ca-actor', email: 'ca-actor@x.test', role: 'platform-admin', regionId, orgUnitId: couA })
    .returning()
  financeActorId = actor!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

let entId: string

beforeEach(async () => {
  await t.client`DELETE FROM copilot_overage_allocation`
  await t.client`DELETE FROM copilot_pool_bill`
  await t.client`DELETE FROM reconciliation_record`
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM reporting_snapshot`
  await t.client`DELETE FROM provider_enterprise WHERE external_id = ${ENT}`
  const [ent] = await t.db
    .insert(schema.providerEnterprise)
    .values({ provider: 'github', externalId: ENT, displayName: ENT, reconciliationMode: 'reconciled' })
    .returning({ id: schema.providerEnterprise.id })
  entId = ent!.id
})

async function mkTeammate(orgUnitId: string): Promise<string> {
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: `oid-ca-${randomUUID().slice(0, 8)}`, email: `ca.${randomUUID().slice(0, 8)}@x.test`, regionId, orgUnitId })
    .returning()
  return tm!.id
}

async function seedBill(overageNetUsd: number, opts?: { includedAllowanceUsd?: number; seats?: number }): Promise<void> {
  await t.db.insert(schema.copilotPoolBill).values({
    month: MONTH,
    providerEnterpriseId: entId,
    providerOrgId: null,
    costOwningUnitId: null,
    seats: opts?.seats === undefined ? null : String(opts.seats),
    licenseNetUsd: null,
    includedAllowanceUsd: opts?.includedAllowanceUsd != null ? opts.includedAllowanceUsd.toFixed(6) : null,
    usageGrossUsd: null,
    overageNetUsd: overageNetUsd.toFixed(6),
    unclassifiedNetUsd: '0',
  })
}

type Lane = 'enterprise' | 'self'

const loginOf = (teammateId: string) => `gh-${teammateId.slice(0, 8)}`

async function bindLogin(teammateId: string, lane: Lane): Promise<void> {
  await t.client`
    INSERT INTO teammate_identity_map (teammate_id, system, identifier, identifier_kind, enterprise_slug, source, verified_at)
    VALUES (${teammateId}::uuid, 'github', ${loginOf(teammateId)}, 'username',
            ${lane === 'enterprise' ? ENT : null}, ${lane === 'enterprise' ? 'directory-sync' : 'self'},
            ${lane === 'enterprise' ? new Date().toISOString() : null}::timestamptz)
    ON CONFLICT DO NOTHING`
}

async function seedUsage(
  teammateId: string,
  costOwningUnitId: string,
  actualUsd: number,
  category = 'copilot_interactive',
  lane: Lane = 'enterprise',
): Promise<void> {
  await bindLogin(teammateId, lane)
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId,
    provider: 'github',
    enterpriseRef: ENT,
    licenseOrg: 'acme',
    periodDate: '2026-06-10',
    category,
    scope: 'teammate',
    costOwningUnitId,
    providerEnterpriseId: entId,
    actualUsd: actualUsd.toFixed(6),
    otelAttributedUsd: '0',
    deltaUsd: actualUsd.toFixed(6),
    spendClass: 'indicative',
    disposition: 'under',
    status: 'applied',
    raw: { login: loginOf(teammateId), periodDate: '2026-06-10' },
  })
}

async function seedSeat(teammateId: string, costOwningUnitId: string, lane: Lane = 'enterprise'): Promise<void> {
  await bindLogin(teammateId, lane)
  await t.db.insert(schema.actualSpend).values({
    teammateId,
    date: MONTH,
    tool: 'copilot-cli',
    inputTokens: 0n,
    outputTokens: 0n,
    costUsd: '39.00',
    source: `copilot-seat:acme-${randomUUID().slice(0, 6)}`,
    category: 'seat-license',
    providerEnterpriseId: entId,
    costOwningUnitId,
    chargebackExempt: false,
    rawPayload: { kind: 'flat-seat', login: loginOf(teammateId) },
  })
}

async function sumAllocated(): Promise<number> {
  const [row] = await t.client<{ s: string }[]>`
    SELECT COALESCE(SUM(allocated_usd), 0)::text AS s FROM copilot_overage_allocation
    WHERE provider_enterprise_id = ${entId}::uuid AND month = ${MONTH}::date`
  return Number(row!.s)
}

describe('copilot-overage-allocation', () => {
  it('(A) consumption-share (default): proportional to usage', async () => {
    const tmA = await mkTeammate(couA)
    const tmB = await mkTeammate(couB)
    await seedUsage(tmA, couA, 300)
    await seedUsage(tmB, couB, 100)
    await seedBill(200)

    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.policy).toBe('consumption-share')
    expect(result.overageNetUsd).toBe(200)
    const byou = new Map(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byou.get(couA)).toBe(150)
    expect(byou.get(couB)).toBe(50)
    expect(await sumAllocated()).toBe(200)
  })

  it('(J) a SELF-ONLY login weighs as unallocated; a directory-bound login homes on its unit; totals equal the bill', async () => {
    const tmA = await mkTeammate(couA)
    const tmC = await mkTeammate(couB)
    await seedUsage(tmA, couA, 50)
    await seedUsage(tmC, couB, 50, 'copilot_interactive', 'self')
    await seedBill(100)

    const run = () =>
      t.db.transaction((tx) =>
        persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
      )
    const byou = new Map((await run()).recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byou.get(couA)).toBe(50)
    expect(byou.has(couB)).toBe(false)
    expect(byou.get(null)).toBe(50)
    expect(await sumAllocated()).toBe(100)

    await bindLogin(tmC, 'enterprise')
    const after = new Map((await run()).recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(after.get(couB)).toBe(50)
    expect(after.has(null)).toBe(false)
    expect(await sumAllocated()).toBe(100)
  })

  it('(J2) a merged record (raw is an array) is verified only when every login in it is bound', async () => {
    const tmA = await mkTeammate(couA)
    await seedUsage(tmA, couA, 40)
    await t.client`
      UPDATE reconciliation_record
      SET raw = ${JSON.stringify([{ login: loginOf(tmA) }, { login: 'gh-unbound-second' }])}::jsonb
      WHERE teammate_id = ${tmA}::uuid`
    await seedBill(40)
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd])).toEqual([[null, 40]])
  })

  it('(J3) seat-share: a self-only seat holder weighs as unallocated', async () => {
    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'seat-share' WHERE id = ${entId}::uuid`
    await seedSeat(await mkTeammate(couA), couA)
    await seedSeat(await mkTeammate(couB), couB, 'self')
    await seedBill(90)
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const byou = new Map(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byou.get(couA)).toBe(45)
    expect(byou.get(null)).toBe(45)
    expect(byou.has(couB)).toBe(false)
    expect(await sumAllocated()).toBe(90)
  })

  it('(K) usage staged on a plain team node homes on the Business Unit above it', async () => {
    const [team] = await t.db
      .insert(schema.orgUnit)
      .values({ regionId, path: `ca.ca-a.team${randomUUID().slice(0, 6)}`, code: `ca-team-${randomUUID().slice(0, 6)}`, displayName: 'team', unitType: 'team', isCostOwningUnit: false })
      .returning()
    const tm = await mkTeammate(team!.id)
    await seedUsage(tm, team!.id, 70)
    await seedBill(70)
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd])).toEqual([[couA, 70]])
  })

  it('(L) consumption-share: a teammate staged under unit A who now sits in B is allocated to B', async () => {
    const mover = await mkTeammate(couB)
    const stayer = await mkTeammate(couA)
    await seedUsage(mover, couA, 60)
    await seedUsage(stayer, couA, 20)
    await seedBill(80)
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const byou = new Map(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byou.get(couB)).toBe(60)
    expect(byou.get(couA)).toBe(20)
    expect(await sumAllocated()).toBe(80)
  })

  it('(L2) seat-share: a seat stamped with unit A whose holder now sits in B counts for B', async () => {
    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'seat-share' WHERE id = ${entId}::uuid`
    await seedSeat(await mkTeammate(couB), couA)
    await seedSeat(await mkTeammate(couA), couA)
    await seedBill(90)
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const byou = new Map(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byou.get(couA)).toBe(45)
    expect(byou.get(couB)).toBe(45)
    expect(await sumAllocated()).toBe(90)
  })

  it('(M) a teammate whose current unit has no cost-owning ancestor is unallocated — never their stamped unit', async () => {
    const [orphan] = await t.db
      .insert(schema.orgUnit)
      .values({ regionId, path: `cz${randomUUID().slice(0, 6)}`, code: `ca-orphan-${randomUUID().slice(0, 6)}`, displayName: 'orphan', unitType: 'team', isCostOwningUnit: false })
      .returning()
    const tm = await mkTeammate(orphan!.id)
    await seedUsage(tm, couA, 30)
    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'consumption-share' WHERE id = ${entId}::uuid`
    await seedBill(30)
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd])).toEqual([[null, 30]])

    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'seat-share' WHERE id = ${entId}::uuid`
    await seedSeat(tm, couA)
    const seats = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(seats.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd])).toEqual([[null, 30]])
  })

  it('(B) excess-share: weight is excess above the blended per-seat share; a zero-excess CoU gets no row', async () => {
    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'excess-share' WHERE id = ${entId}::uuid`
    const tmA = await mkTeammate(couA)
    const tmB = await mkTeammate(couB)
    await seedUsage(tmA, couA, 120)
    await seedUsage(tmB, couB, 40)
    await seedBill(70, { includedAllowanceUsd: 100, seats: 2 })

    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.recipients).toHaveLength(1)
    expect(result.recipients[0]!.costOwningUnitId).toBe(couA)
    expect(result.recipients[0]!.allocatedUsd).toBe(70)
    expect(await sumAllocated()).toBe(70)
  })

  it('excess-share with a fractional seat quantity divides the allowance by the quantity as reported, never by a rounded one', async () => {
    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'excess-share' WHERE id = ${entId}::uuid`
    const tmA = await mkTeammate(couA)
    const tmB = await mkTeammate(couB)
    await seedUsage(tmA, couA, 120)
    await seedUsage(tmB, couB, 60)
    await seedBill(50, { includedAllowanceUsd: 100, seats: 2.5 })

    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const byUnit = new Map(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byUnit).toEqual(new Map([[couA, 40], [couB, 10]]))
    expect(await sumAllocated()).toBe(50)
  })

  it('(C) excess-equal: equal weight across everyone over the per-seat share, regardless of HOW FAR over', async () => {
    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'excess-equal' WHERE id = ${entId}::uuid`
    const tmA = await mkTeammate(couA)
    const tmB = await mkTeammate(couB)
    const tmC = await mkTeammate(couC)
    await seedUsage(tmA, couA, 120)
    await seedUsage(tmB, couB, 80)
    await seedUsage(tmC, couC, 40)
    await seedBill(100, { includedAllowanceUsd: 100, seats: 2 })

    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const byou = new Map(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byou.get(couA)).toBe(50)
    expect(byou.get(couB)).toBe(50)
    expect(byou.has(couC)).toBe(false)
    expect(await sumAllocated()).toBe(100)
  })

  it('(D) seat-share: equal weight per ACTIVE SEAT (the roster), not usage', async () => {
    await t.client`UPDATE provider_enterprise SET overage_allocation_policy = 'seat-share' WHERE id = ${entId}::uuid`
    const tmA1 = await mkTeammate(couA)
    const tmA2 = await mkTeammate(couA)
    const tmB1 = await mkTeammate(couB)
    await seedSeat(tmA1, couA)
    await seedSeat(tmA2, couA)
    await seedSeat(tmB1, couB)
    await seedBill(90)

    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const byou = new Map(result.recipients.map((r) => [r.costOwningUnitId, r.allocatedUsd]))
    expect(byou.get(couA)).toBe(60)
    expect(byou.get(couB)).toBe(30)
    expect(await sumAllocated()).toBe(90)
  })

  it('(E) deterministic remainder: an uneven 3-way split is stable across a rerun', async () => {
    const tmA = await mkTeammate(couA)
    const tmB = await mkTeammate(couB)
    const tmC = await mkTeammate(couC)
    await seedUsage(tmA, couA, 100)
    await seedUsage(tmB, couB, 100)
    await seedUsage(tmC, couC, 100)
    await seedBill(100)

    const run = () =>
      t.db.transaction((tx) =>
        persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
      )
    const first = await run()
    const second = await run()
    function sortRecipients(result: Awaited<ReturnType<typeof run>>) {
      return result.recipients
        .map((r) => ({ costOwningUnitId: r.costOwningUnitId, allocatedUsd: r.allocatedUsd }))
        .sort((a, b) => (a.costOwningUnitId ?? '').localeCompare(b.costOwningUnitId ?? ''))
    }
    expect(sortRecipients(second)).toEqual(sortRecipients(first))
    expect(await sumAllocated()).toBe(100)
  })

  it('(F) conservation is asserted from a FRESH read-back after persistence', async () => {
    const tmA = await mkTeammate(couA)
    await seedUsage(tmA, couA, 50)
    await seedBill(33.33)
    await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const [row] = await t.client<{ s: string; overage: string }[]>`
      SELECT SUM(allocated_usd)::text AS s, MAX(overage_net_usd)::text AS overage FROM copilot_overage_allocation
      WHERE provider_enterprise_id = ${entId}::uuid AND month = ${MONTH}::date`
    expect(Number(row!.s)).toBeCloseTo(33.33, 2)
    expect(Number(row!.overage)).toBeCloseTo(33.33, 2)
  })

  it('(G) idempotent rerun: re-running with unchanged inputs does not duplicate or drift rows', async () => {
    const tmA = await mkTeammate(couA)
    const tmB = await mkTeammate(couB)
    await seedUsage(tmA, couA, 300)
    await seedUsage(tmB, couB, 100)
    await seedBill(200)

    await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const firstRows = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM copilot_overage_allocation`
    await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    const secondRows = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM copilot_overage_allocation`
    expect(secondRows[0]!.n).toBe(firstRows[0]!.n)
    expect(await sumAllocated()).toBe(200)
  })

  it('(H) zero attributable weight -> one explicit unallocated row for the WHOLE overage net', async () => {
    await seedBill(450)
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.unallocated).toBe(true)
    expect(result.recipients).toHaveLength(1)
    expect(result.recipients[0]!.costOwningUnitId).toBeNull()
    expect(result.recipients[0]!.allocatedUsd).toBe(450)
    expect(await sumAllocated()).toBe(450)
  })

  it('(H2) a half-cent overage net conserves in BOTH the zero-weight and weighted branches', async () => {
    await seedBill(1000.005)
    const unweighted = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(unweighted.unallocated).toBe(true)
    expect(unweighted.recipients[0]!.allocatedUsd).toBe(1000.01)
    expect(await sumAllocated()).toBe(1000.01)

    const tmA = await mkTeammate(couA)
    await seedUsage(tmA, couA, 10)
    const weighted = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(weighted.unallocated).toBe(false)
    expect(await sumAllocated()).toBe(1000.01)
  })

  it('(zero overage) a $0 recompute clears any stale prior allocation and writes nothing', async () => {
    const tmA = await mkTeammate(couA)
    await seedUsage(tmA, couA, 100)
    await seedBill(200)
    await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(await sumAllocated()).toBe(200)
    const [{ n: auditBefore }] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n
      FROM audit_event
      WHERE event_type = 'copilot-overage-allocation-computed'
        AND subject_id = ${entId}::uuid
    `

    await t.client`UPDATE copilot_pool_bill SET overage_net_usd = 0 WHERE provider_enterprise_id = ${entId}::uuid AND month = ${MONTH}::date`
    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.skippedZeroOverage).toBe(true)
    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM copilot_overage_allocation`
    expect(Number(n)).toBe(0)
    const [{ n: auditAfter }] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n
      FROM audit_event
      WHERE event_type = 'copilot-overage-allocation-computed'
        AND subject_id = ${entId}::uuid
    `
    expect(Number(auditAfter)).toBe(Number(auditBefore) + 1)
  })

  it('(I) a month that has been CLOSED still accepts the write — the bill always lands', async () => {
    const tmA = await mkTeammate(couA)
    await seedUsage(tmA, couA, 100)
    await seedBill(50)

    await t.db.transaction((tx) =>
      closeReportingSnapshot(tx, { periodMonth: MONTH, actorTeammateId: financeActorId }),
    )

    const result = await t.db.transaction((tx) =>
      persistCopilotOverageAllocation(tx, { providerEnterpriseId: entId, enterpriseExternalId: ENT, month: MONTH, actorSystem: 'test' }),
    )
    expect(result.skippedZeroOverage).toBe(false)
    expect(await sumAllocated()).toBe(50)
  })
})
