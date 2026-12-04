// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runBudgetAlert } from '../../../server/workers/budget-alert'
import { fetchProjectAllocations } from '../../../server/usage/consumption'
import { countsForViewer } from '../../../server/alerts'
import { withRlsContext, type RlsContext } from '../../../server/db/rls'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let regionId: string
let buId: string
let priyaId: string
let lenaId: string
let rateCardId: string
let rateCardVersion: number

const NOW = new Date('2026-05-15T12:00:00Z')
const MONTH = '2026-05'

type Kind = 'over-budget' | 'budget-nearly-used'

interface ConditionRow {
  id: string
  subject_key: string
  project_id: string | null
  region_id: string | null
  open: boolean
  facts: Record<string, unknown> & {
    line: string
    project: string
    usedUsd: number
    capUsd: number
    overBy: number
    otelPct: number
    anthroPct: number
    month: string
  }
}

async function episodes(kind: Kind, projectId: string): Promise<ConditionRow[]> {
  return t.client<ConditionRow[]>`
    SELECT id::text AS id, subject_key, project_id::text AS project_id, region_id::text AS region_id,
           (cleared_at IS NULL) AS open, facts::jsonb AS facts
      FROM alert_condition
     WHERE kind = ${kind} AND project_id = ${projectId}::uuid
     ORDER BY opened_at, id`
}

async function openCondition(kind: Kind, projectId: string): Promise<ConditionRow | undefined> {
  return (await episodes(kind, projectId)).find((r) => r.open)
}

const counts = (teammateId: string) => {
  const ctx: RlsContext = { userTeammateId: teammateId, userRole: 'developer', userRegionId: regionId, userOrgPath: 'apac' }
  return withRlsContext(t.db, ctx, (tx) => countsForViewer(tx))
}

async function newAuditId(): Promise<string> {
  const [e] = await t.db
    .insert(schema.auditEvent)
    .values({
      eventType: 'allocation-created',
      actorTeammateId: priyaId,
      subjectKind: 'project',
      payload: { test: true },
    })
    .returning({ id: schema.auditEvent.id })
  return e!.id
}

async function createProject(code: string, at: { regionId?: string; unitId?: string } = {}): Promise<string> {
  const [p] = await t.db
    .insert(schema.project)
    .values({
      code,
      codeHash: `h-${code.toLowerCase()}`,
      displayName: `Project ${code}`,
      type: 'billable',
      regionId: at.regionId ?? regionId,
      costOwningUnitId: at.unitId ?? buId,
    })
    .returning({ id: schema.project.id })
  return p!.id
}

async function createBaselineAllocation(
  projectId: string,
  budgetUsd: string,
  effective = '[2026-05-01T00:00:00+00,2026-06-01T00:00:00+00)',
): Promise<void> {
  await t.db.insert(schema.allocation).values({
    scopeType: 'project',
    scopeId: projectId,
    budgetUsd,
    effective,
    allocationKind: 'baseline',
    auditEventId: await newAuditId(),
  })
}

async function addTopUp(projectId: string, budgetUsd: string, effective: string): Promise<void> {
  await t.db.insert(schema.allocation).values({
    scopeType: 'project',
    scopeId: projectId,
    budgetUsd,
    effective,
    allocationKind: 'top-up',
    auditEventId: await newAuditId(),
  })
}

async function recordSpend(
  projectId: string,
  costUsd: string,
  tsEvent: Date,
  teammateId: string = priyaId,
  identityState?: string,
): Promise<void> {
  const sessionId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: sessionId,
    principalOid: `oid-${sessionId}`,
    teammateId,
    projectCodeHash: `h-spend-${sessionId.slice(0, 8)}`,
    rawProjectCode: 'SPEND',
    tool: 'claude-code',
    sessionTokenHash: `tok-${sessionId}`,
    tsStart: tsEvent,
    regionId,
    orgUnitId: buId,
    costOwningUnitId: buId,
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId: sessionId,
    teammateId,
    projectId,
    regionId,
    orgUnitId: buId,
    costOwningUnitId: buId,
    tool: 'claude-code',
    model: 'claude-opus-4-1',
    tokenType: 'output',
    tokens: 1000n,
    costUsd,
    rateCardId,
    rateCardVersion,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    identityState,
    tsEvent,
  })
}

async function recordCopilotUsage(
  projectId: string,
  costUsd: string,
  day: string,
  teammateId: string = priyaId,
): Promise<void> {
  await t.db.insert(schema.unaccountedUsage).values({
    teammateId,
    regionId,
    orgUnitId: buId,
    projectId,
    day,
    tool: 'copilot-cli',
    costUsd,
    tokens: 0n,
  })
}

beforeAll(async () => {
  t = await startTestDb()

  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'apac-ba', displayName: 'APAC' })
    .returning()
  regionId = region!.id

  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'apac.svc',
      code: 'svc',
      displayName: 'Services',
      unitType: 'bu',
    })
    .returning()
  buId = bu!.id

  const [priya] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'oid-priya-ba',
      email: 'priya.ba@example.com',
      regionId,
      orgUnitId: buId,
      signedInAt: new Date(),
    })
    .returning()
  priyaId = priya!.id

  const [lena] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'oid-lena-ba',
      email: 'lena.ba@example.com',
      regionId,
      orgUnitId: buId,
      signedInAt: new Date(),
    })
    .returning()
  lenaId = lena!.id

  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  rateCardId = rc!.id
  rateCardVersion = rc!.version
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('runBudgetAlert: which projects are over, and the facts the condition carries', () => {
  it('opens one over-budget condition with the facts the lists and the email read when spend > cap', async () => {
    const projectId = await createProject('BA-OVER')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '60.00', new Date('2026-05-10T10:00:00Z'), priyaId)
    await recordSpend(projectId, '90.00', new Date('2026-05-12T10:00:00Z'), lenaId)

    const result = await runBudgetAlert(t.db, { now: NOW })
    expect(result.alertsDispatched).toBeGreaterThanOrEqual(1)

    const rows = await episodes('over-budget', projectId)
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.open).toBe(true)
    expect(row.subject_key).toBe(`project:${projectId}:${MONTH}`)
    expect(row.project_id).toBe(projectId)
    expect(row.region_id).toBe(regionId)
    expect(row.facts.line).toBe('Project BA-OVER was $50.00 over its May budget at an hourly check')
    expect(row.facts.month).toBe(MONTH)
    expect(row.facts.project).toBe('BA-OVER')
    expect(row.facts.href).toBe('/projects/BA-OVER')
    expect(row.facts.usedUsd).toBe(150)
    expect(row.facts.capUsd).toBe(100)
    expect(row.facts.overBy).toBe(50)
    expect(row.facts.otelPct).toBe(1)
    expect(row.facts.anthroPct).toBe(0)
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(0)
  })

  it('PROVENANCE: an arm-2-only overage reports anthroPct = 1, otelPct = 0', async () => {
    const projectId = await createProject('BA-PROV-RECON')
    await createBaselineAllocation(projectId, '40.00')
    await recordCopilotUsage(projectId, '90.00', '2026-05-06')

    await runBudgetAlert(t.db, { now: NOW })
    const row = await openCondition('over-budget', projectId)
    expect(row!.facts.usedUsd).toBeCloseTo(90, 6)
    expect(row!.facts.otelPct).toBeCloseTo(0, 6)
    expect(row!.facts.anthroPct).toBeCloseTo(1, 6)
  })

  it('PROVENANCE: a MIXED overage reports the real ratio, and both legs sum to 1', async () => {
    const projectId = await createProject('BA-PROV-MIXED')
    await createBaselineAllocation(projectId, '50.00')
    await recordSpend(projectId, '30.00', new Date('2026-05-09T10:00:00Z'))
    await recordCopilotUsage(projectId, '70.00', '2026-05-07')

    await runBudgetAlert(t.db, { now: NOW })
    const row = await openCondition('over-budget', projectId)
    expect(row!.facts.usedUsd).toBeCloseTo(100, 6)
    expect(row!.facts.overBy).toBeCloseTo(50, 6)
    expect(row!.facts.otelPct).toBeCloseTo(0.3, 6)
    expect(row!.facts.anthroPct).toBeCloseTo(0.7, 6)
    expect(row!.facts.otelPct + row!.facts.anthroPct).toBeCloseTo(1, 6)
  })

  it('PROVENANCE: provisional spend is excluded from the total AND from both shares', async () => {
    const projectId = await createProject('BA-PROV-EXCLUDED')
    await createBaselineAllocation(projectId, '40.00')
    await recordSpend(projectId, '60.00', new Date('2026-05-09T10:00:00Z'), priyaId)
    await recordSpend(projectId, '25.00', new Date('2026-05-10T10:00:00Z'), lenaId, 'provisional')

    await runBudgetAlert(t.db, { now: NOW })
    const row = await openCondition('over-budget', projectId)
    expect(row!.facts.usedUsd).toBeCloseTo(60, 6)
    expect(row!.facts.otelPct).toBeCloseTo(1, 6)
    expect(row!.facts.anthroPct).toBeCloseTo(0, 6)
    expect(row!.facts.otelPct + row!.facts.anthroPct).toBeCloseTo(1, 6)
  })

  it('MONTH TO DATE: spend dated LATER THIS MONTH does not count today', async () => {
    const projectId = await createProject('BA-FUTURE')
    await createBaselineAllocation(projectId, '50.00')
    await recordSpend(projectId, '30.00', new Date('2026-05-10T10:00:00Z'))
    await recordSpend(projectId, '80.00', new Date('2026-05-20T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)

    await runBudgetAlert(t.db, { now: new Date('2026-05-25T12:00:00Z') })
    const after = await openCondition('over-budget', projectId)
    expect(after!.facts.usedUsd).toBeCloseTo(110, 6)
  })

  it('skips projects whose spend is under cap (and under 80%)', async () => {
    const projectId = await createProject('BA-UNDER')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '50.00', new Date('2026-05-10T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(0)
  })

  it('skips projects with no allocation (cap = 0 means no over-budget concept)', async () => {
    const projectId = await createProject('BA-NOALLOC')
    await recordSpend(projectId, '500.00', new Date('2026-05-10T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)
  })

  it('excludes PROVISIONAL spend from the cap (provisional-only over cap -> nothing)', async () => {
    const projectId = await createProject('BA-PROV')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '150.00', new Date('2026-05-10T10:00:00Z'), priyaId, 'provisional')

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)
  })

  it('counts CONFIRMED spend toward the cap (condition opens)', async () => {
    const projectId = await createProject('BA-CONF')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '150.00', new Date('2026-05-10T10:00:00Z'), priyaId, 'confirmed')

    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('over-budget', projectId)).toBeDefined()
  })

  it('COPILOT: a project over cap purely on unaccounted (Copilot) usage opens', async () => {
    const projectId = await createProject('BA-COPILOT')
    await createBaselineAllocation(projectId, '50.00')
    await recordCopilotUsage(projectId, '80.00', '2026-05-10')

    const res = await runBudgetAlert(t.db, { now: NOW })
    expect(res.alertsDispatched).toBeGreaterThanOrEqual(1)
    expect(await openCondition('over-budget', projectId)).toBeDefined()
  })

  it('COPILOT: claude + copilot spend SUM against one cap (neither lane alone trips it)', async () => {
    const projectId = await createProject('BA-MIXED')
    await createBaselineAllocation(projectId, '50.00')
    await recordSpend(projectId, '30.00', new Date('2026-05-09T10:00:00Z'))
    await recordCopilotUsage(projectId, '30.00', '2026-05-11')

    const res = await runBudgetAlert(t.db, { now: NOW })
    expect(res.alertsDispatched).toBeGreaterThanOrEqual(1)
    const row = await openCondition('over-budget', projectId)
    expect(row!.facts.usedUsd).toBeCloseTo(60, 6)
  })

  it('MID-MONTH TOP-UP in force counts toward the cap (not month-start containment)', async () => {
    const projectId = await createProject('BA-TOPUP')
    await createBaselineAllocation(projectId, '50.00')
    await addTopUp(projectId, '100.00', '[2026-05-14T00:00:00+00,2026-06-01T00:00:00+00)')
    await recordSpend(projectId, '90.00', new Date('2026-05-10T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(0)
  })

  it('SUCCESSIVE BASELINES do not double the cap (only the one in force now counts)', async () => {
    const projectId = await createProject('BA-SUCCESSIVE')
    await createBaselineAllocation(projectId, '50.00', '[2026-05-01T00:00:00+00,2026-05-15T00:00:00+00)')
    await createBaselineAllocation(projectId, '50.00', '[2026-05-15T00:00:00+00,2026-06-01T00:00:00+00)')
    await recordSpend(projectId, '80.00', new Date('2026-05-10T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    const row = await openCondition('over-budget', projectId)
    expect(row!.facts.capUsd).toBe(50)
  })

  it('MID-MONTH BASELINE: the cap is the budget the project page shows, baseline and top-up together', async () => {
    const projectId = await createProject('BA-MIDBASE')
    await createBaselineAllocation(projectId, '1000.00', '[2026-05-10T00:00:00+00,2026-06-01T00:00:00+00)')
    await addTopUp(projectId, '25.00', '[2026-05-10T00:00:00+00,2026-06-01T00:00:00+00)')
    await recordSpend(projectId, '30.00', new Date('2026-05-12T10:00:00Z'))
    const page = await fetchProjectAllocations(t.db, [projectId], NOW.toISOString())
    expect(page.get(projectId)).toBe(1025)

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)

    await recordSpend(projectId, '1000.00', new Date('2026-05-13T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    const row = await openCondition('over-budget', projectId)
    expect(row!.facts.capUsd).toBe(1025)
  })

  it('excludes burst-kind allocations from the cap', async () => {
    const projectId = await createProject('BA-BURST')
    await createBaselineAllocation(projectId, '100.00')
    await t.db.insert(schema.allocation).values({
      scopeType: 'project',
      scopeId: projectId,
      budgetUsd: '500.00',
      effective: '[2026-05-10T00:00:00+00,2026-05-20T00:00:00+00)',
      allocationKind: 'burst',
      auditEventId: await newAuditId(),
    })
    await recordSpend(projectId, '150.00', new Date('2026-05-12T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    const row = await openCondition('over-budget', projectId)
    expect(row!.facts.capUsd).toBe(100)
  })

  it('EXCLUDES ingest-only spend (non-Code Claude surfaces / copilot-agent) from every project budget — it can never carry a project_id (mig 0101, A3 design decision, §3.1 R1-M2)', async () => {
    const projectId = await createProject('BA-INGESTONLY')
    await createBaselineAllocation(projectId, '50.00')
    await t.db.insert(schema.actualSpend).values({
      teammateId: priyaId,
      date: '2026-05-12',
      tool: 'claude-ai',
      inputTokens: 0n,
      outputTokens: 0n,
      costUsd: '999.00',
      source: 'anthropic-analytics-api',
    })

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)
  })
})

describe('runBudgetAlert: one episode while it stays true', () => {
  it('a second run in the month refreshes the one open episode (skippedExisting), and opens no second', async () => {
    const projectId = await createProject('BA-IDEM')
    await createBaselineAllocation(projectId, '50.00')
    await recordSpend(projectId, '80.00', new Date('2026-05-10T10:00:00Z'))

    const first = await runBudgetAlert(t.db, { now: NOW })
    expect(first.projectsScanned).toBeGreaterThanOrEqual(1)
    const [opened] = await episodes('over-budget', projectId)
    expect(opened!.open).toBe(true)

    await recordSpend(projectId, '10.00', new Date('2026-05-16T10:00:00Z'))
    const second = await runBudgetAlert(t.db, { now: new Date('2026-05-17T12:00:00Z') })
    expect(second.skippedExisting).toBeGreaterThanOrEqual(1)
    const rows = await episodes('over-budget', projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe(opened!.id)
    expect(rows[0]!.open).toBe(true)
    expect(rows[0]!.facts.usedUsd).toBe(90)
    expect(rows[0]!.facts.line).toBe('Project BA-IDEM was $40.00 over its May budget at an hourly check')
  })
})

describe('runBudgetAlert: who sees it (counts, never an inbox item)', () => {
  const who = {} as Record<'region' | 'unitOwned' | 'unitNobody' | 'mgr' | 'owner' | 'admin' | 'platform' | 'member', string>

  beforeAll(async () => {
    const [r] = await t.db.insert(schema.region).values({ code: 'apac-bb', displayName: 'APAC B' }).returning()
    who.region = r!.id
    const unit = async (code: string) =>
      (
        await t.db
          .insert(schema.orgUnit)
          .values({ regionId: who.region, path: `apacb.${code}`, code, displayName: code, unitType: 'bu', isCostOwningUnit: true })
          .returning()
      )[0]!.id
    who.unitOwned = await unit('baowned')
    who.unitNobody = await unit('banobody')
    const person = async (oid: string, role: string, orgUnitId: string) =>
      (
        await t.db
          .insert(schema.teammate)
          .values({ entraOid: oid, email: `${oid}@budget-alert.test`, role, regionId: who.region, orgUnitId, signedInAt: new Date() })
          .returning()
      )[0]!.id
    who.mgr = await person('ba-aud-mgr', 'manager', who.unitOwned)
    who.owner = await person('ba-aud-owner', 'developer', who.unitOwned)
    who.admin = await person('ba-aud-admin', 'admin', who.unitOwned)
    who.platform = await person('ba-aud-platform', 'platform-admin', who.unitOwned)
    who.member = await person('ba-aud-member', 'developer', who.unitOwned)
    await t.db.insert(schema.couOwner).values({ orgUnitId: who.unitOwned, teammateId: who.owner })
  })

  it('the manager on My projects, the unit owner on Business Units, a project with nobody on Admin for its region; contributors and members see nothing', async () => {
    const managed = await createProject('BA-AUD-MANAGED', { regionId: who.region, unitId: who.unitOwned })
    await createBaselineAllocation(managed, '100.00')
    await t.db.insert(schema.projectAssignment).values([
      { projectId: managed, teammateId: who.mgr, effective: '[2026-04-01T00:00:00+00,)', role: 'manager' },
      { projectId: managed, teammateId: who.member, effective: '[2026-04-01T00:00:00+00,)', role: 'member' },
    ])
    await recordSpend(managed, '150.00', new Date('2026-05-10T10:00:00Z'), who.member)
    const orphanOver = await createProject('BA-AUD-ORPHAN', { regionId: who.region, unitId: who.unitNobody })
    await createBaselineAllocation(orphanOver, '100.00')
    await recordSpend(orphanOver, '120.00', new Date('2026-05-10T10:00:00Z'))
    const orphanNearly = await createProject('BA-AUD-ORPHAN-NEAR', { regionId: who.region, unitId: who.unitNobody })
    await createBaselineAllocation(orphanNearly, '100.00')
    await recordSpend(orphanNearly, '85.00', new Date('2026-05-10T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('over-budget', managed)).toBeDefined()
    expect(await openCondition('over-budget', orphanOver)).toBeDefined()
    expect(await openCondition('budget-nearly-used', orphanNearly)).toBeDefined()

    expect(await counts(who.mgr)).toEqual({ 'my-projects': 1 })
    expect(await counts(who.owner)).toEqual({ 'business-units': 1 })
    expect(await counts(who.admin)).toEqual({ 'admin-projects': 2 })
    expect((await counts(who.platform))['admin-projects']).toBeGreaterThanOrEqual(2)
    expect(await counts(who.member)).toEqual({})
    expect(await counts(priyaId)).toEqual({})
    expect(await counts(lenaId)).toEqual({})

    await addTopUp(orphanOver, '100.00', '[2026-05-15T00:00:00+00,2026-06-01T00:00:00+00)')
    await runBudgetAlert(t.db, { now: NOW })
    expect(await counts(who.admin)).toEqual({ 'admin-projects': 1 })
  })

  it('AUDIENCE: a Copilot-only overage opens (the trigger reads the Copilot lane), and its contributor is not told', async () => {
    const projectId = await createProject('BA-AUDIENCE')
    await createBaselineAllocation(projectId, '50.00')
    await recordCopilotUsage(projectId, '90.00', '2026-05-12', priyaId)

    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('over-budget', projectId)).toBeDefined()
    expect(await counts(priyaId)).toEqual({})
  })

  it('nobody gets an inbox item of either category, after every run in this file so far', async () => {
    const [row] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM inbox_item WHERE category IN ('over-budget', 'budget-nearly-used')`
    expect(row!.n).toBe(0)
  })
})

describe('runBudgetAlert: budget nearly used (#575)', () => {
  it('NEARLY USED: a project at 82% opens one condition, and a later run in the month refreshes it', async () => {
    const projectId = await createProject('BA-NEAR')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '82.00', new Date('2026-05-10T10:00:00Z'))

    const first = await runBudgetAlert(t.db, { now: NOW })
    expect(first.nearlyUsedDispatched).toBeGreaterThanOrEqual(1)
    const rows = await episodes('budget-nearly-used', projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.open).toBe(true)
    expect(rows[0]!.subject_key).toBe(`project:${projectId}:${MONTH}`)
    expect(rows[0]!.region_id).toBe(regionId)
    expect(rows[0]!.facts.line).toBe('Project BA-NEAR has used 82% of its May budget')
    expect(rows[0]!.facts).toMatchObject({
      project: 'BA-NEAR',
      projectName: 'Project BA-NEAR',
      usedUsd: 82,
      capUsd: 100,
      thresholdPct: 0.8,
      dayOfMonth: 15,
      daysInMonth: 31,
      month: MONTH,
      href: '/projects/BA-NEAR',
    })
    expect(rows[0]!.facts.usedPct as number).toBeCloseTo(0.82, 6)
    expect(await episodes('over-budget', projectId)).toHaveLength(0)

    const second = await runBudgetAlert(t.db, { now: new Date('2026-05-20T12:00:00Z') })
    expect(second.nearlyUsedSkippedExisting).toBeGreaterThanOrEqual(1)
    const again = await episodes('budget-nearly-used', projectId)
    expect(again).toHaveLength(1)
    expect(again[0]!.id).toBe(rows[0]!.id)
    expect(again[0]!.open).toBe(true)
    expect(again[0]!.facts.dayOfMonth).toBe(20)
  })

  it('NEARLY USED: under 80% gets nothing; exactly 80% and exactly the cap are nearly used, not over', async () => {
    const under = await createProject('BA-NEAR-UNDER')
    await createBaselineAllocation(under, '100.00')
    await recordSpend(under, '79.00', new Date('2026-05-10T10:00:00Z'))
    const at80 = await createProject('BA-NEAR-AT80')
    await createBaselineAllocation(at80, '100.00')
    await recordSpend(at80, '80.00', new Date('2026-05-10T10:00:00Z'))
    const atCap = await createProject('BA-NEAR-ATCAP')
    await createBaselineAllocation(atCap, '100.00')
    await recordSpend(atCap, '100.00', new Date('2026-05-10T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('budget-nearly-used', under)).toHaveLength(0)
    expect((await openCondition('budget-nearly-used', at80))!.facts.line).toBe('Project BA-NEAR-AT80 has used 80% of its May budget')
    expect((await openCondition('budget-nearly-used', atCap))!.facts.line).toBe('Project BA-NEAR-ATCAP has used 100% of its May budget')
    expect(await episodes('over-budget', atCap)).toHaveLength(0)
  })

  it('NEARLY USED: the percentage is floored, so 99.7% never reads "100%"', async () => {
    const projectId = await createProject('BA-NEAR-FLOOR')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '99.70', new Date('2026-05-10T10:00:00Z'))

    await runBudgetAlert(t.db, { now: NOW })
    const row = await openCondition('budget-nearly-used', projectId)
    expect(row!.facts.line).toBe('Project BA-NEAR-FLOOR has used 99% of its May budget')
  })

  it('NEARLY USED: a project that jumps from 70% to 105% between runs is over budget only', async () => {
    const projectId = await createProject('BA-NEAR-JUMP')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '70.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(0)

    await recordSpend(projectId, '35.00', new Date('2026-05-16T10:00:00Z'))
    await runBudgetAlert(t.db, { now: new Date('2026-05-17T12:00:00Z') })
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(0)
    expect(await openCondition('over-budget', projectId)).toBeDefined()
  })

  it('NEARLY USED: going over clears "nearly" and opens "over"', async () => {
    const projectId = await createProject('BA-NEAR-OVER')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '85.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('budget-nearly-used', projectId)).toBeDefined()

    await recordSpend(projectId, '20.00', new Date('2026-05-16T10:00:00Z'))
    const res = await runBudgetAlert(t.db, { now: new Date('2026-05-17T12:00:00Z') })
    expect(res.cleared).toBeGreaterThanOrEqual(1)
    const nearly = await episodes('budget-nearly-used', projectId)
    expect(nearly).toHaveLength(1)
    expect(nearly[0]!.open).toBe(false)
    const over = await openCondition('over-budget', projectId)
    expect(over!.facts.line).toBe('Project BA-NEAR-OVER was $5.00 over its May budget at an hourly check')
  })

  it('NEARLY USED: a budget raised so spend is under 80% again clears it', async () => {
    const projectId = await createProject('BA-NEAR-RAISED-UNDER')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '82.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('budget-nearly-used', projectId)).toBeDefined()

    await addTopUp(projectId, '100.00', '[2026-05-15T00:00:00+00,2026-06-01T00:00:00+00)')
    await runBudgetAlert(t.db, { now: new Date('2026-05-16T12:00:00Z') })
    const rows = await episodes('budget-nearly-used', projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.open).toBe(false)
  })

  it('NEARLY USED: spend corrected back under an unchanged cap clears "over" and opens "nearly" on the corrected figure', async () => {
    const projectId = await createProject('BA-NEAR-AFTER')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '120.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('over-budget', projectId)).toBeDefined()

    await t.client`UPDATE attribution_record SET identity_state = 'provisional'
      WHERE project_id = ${projectId}::uuid`
    await recordSpend(projectId, '85.00', new Date('2026-05-11T10:00:00Z'))
    await runBudgetAlert(t.db, { now: new Date('2026-05-16T12:00:00Z') })
    expect(await openCondition('over-budget', projectId)).toBeUndefined()
    const nearly = await openCondition('budget-nearly-used', projectId)
    expect(nearly!.facts.usedUsd).toBe(85)
    expect(nearly!.facts.capUsd).toBe(100)
  })

  it('NEARLY USED: a top-up past the overrun clears "over" and opens one "nearly" for the new budget', async () => {
    const projectId = await createProject('BA-NEAR-RAISED')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '120.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('over-budget', projectId)).toBeDefined()

    await addTopUp(projectId, '40.00', '[2026-05-15T00:00:00+00,2026-06-01T00:00:00+00)')
    await runBudgetAlert(t.db, { now: new Date('2026-05-16T12:00:00Z') })
    expect(await openCondition('over-budget', projectId)).toBeUndefined()
    const near = await episodes('budget-nearly-used', projectId)
    expect(near).toHaveLength(1)
    expect(near[0]!.open).toBe(true)
    expect(near[0]!.facts.capUsd).toBe(140)

    await runBudgetAlert(t.db, { now: new Date('2026-05-16T13:00:00Z') })
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(1)
  })

  it('NEARLY USED: a project with no budget gets nothing', async () => {
    const projectId = await createProject('BA-NEAR-NOBUDGET')
    await recordSpend(projectId, '82.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(0)
  })
})

describe('runBudgetAlert: cleared when dealt with', () => {
  it('a top-up above spend clears it on the next run; a new overrun of the raised budget is a new episode, opened once', async () => {
    const projectId = await createProject('BA-RAISE')
    await createBaselineAllocation(projectId, '1000.00')
    await recordSpend(projectId, '1013.00', new Date('2026-05-05T10:00:00Z'))
    await runBudgetAlert(t.db, { now: new Date('2026-05-06T12:00:00Z') })
    let rows = await episodes('over-budget', projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.facts.line).toBe('Project BA-RAISE was $13.00 over its May budget at an hourly check')

    await addTopUp(projectId, '500.00', '[2026-05-10T00:00:00+00,2026-06-01T00:00:00+00)')
    const clearing = await runBudgetAlert(t.db, { now: new Date('2026-05-10T12:00:00Z') })
    expect(clearing.cleared).toBeGreaterThanOrEqual(1)
    rows = await episodes('over-budget', projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.open).toBe(false)
    expect(await episodes('budget-nearly-used', projectId)).toHaveLength(0)

    await recordSpend(projectId, '500.00', new Date('2026-05-11T10:00:00Z'))
    const reopening = await runBudgetAlert(t.db, { now: new Date('2026-05-12T12:00:00Z') })
    expect(reopening.alertsDispatched).toBeGreaterThanOrEqual(1)
    rows = await episodes('over-budget', projectId)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.open).toBe(false)
    expect(rows[1]!.open).toBe(true)
    expect(rows[1]!.subject_key).toBe(rows[0]!.subject_key)
    expect(rows[1]!.facts.capUsd).toBe(1500)
    expect(rows[1]!.facts.line).toBe('Project BA-RAISE was $13.00 over its May budget at an hourly check')

    await runBudgetAlert(t.db, { now: new Date('2026-05-12T13:00:00Z') })
    expect(await episodes('over-budget', projectId)).toHaveLength(2)
  })

  it('it clears when the project\'s spend has since fallen to nothing (a correction, then a top-up)', async () => {
    const projectId = await createProject('BA-RAISE-ZERO')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '150.00', new Date('2026-05-05T10:00:00Z'))
    await runBudgetAlert(t.db, { now: new Date('2026-05-06T12:00:00Z') })
    expect(await openCondition('over-budget', projectId)).toBeDefined()
    await t.client`UPDATE attribution_record SET identity_state = 'provisional' WHERE project_id = ${projectId}::uuid`
    await addTopUp(projectId, '100.00', '[2026-05-07T00:00:00+00,2026-06-01T00:00:00+00)')
    await runBudgetAlert(t.db, { now: new Date('2026-05-08T12:00:00Z') })
    const rows = await episodes('over-budget', projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.open).toBe(false)
  })

  it('a project whose end date passes is cleared; one already ended is never reported', async () => {
    const ending = await createProject('BA-ENDING')
    await createBaselineAllocation(ending, '100.00')
    await recordSpend(ending, '150.00', new Date('2026-05-10T10:00:00Z'))
    const nearlyEnding = await createProject('BA-ENDING-NEAR')
    await createBaselineAllocation(nearlyEnding, '100.00')
    await recordSpend(nearlyEnding, '90.00', new Date('2026-05-10T10:00:00Z'))
    const ended = await createProject('BA-ENDED')
    await createBaselineAllocation(ended, '100.00')
    await recordSpend(ended, '150.00', new Date('2026-05-10T10:00:00Z'))
    await t.client`UPDATE project SET end_date = '2026-05-16T00:00:00Z' WHERE id IN (${ending}::uuid, ${nearlyEnding}::uuid)`
    await t.client`UPDATE project SET end_date = '2026-05-12T00:00:00Z' WHERE id = ${ended}::uuid`

    await runBudgetAlert(t.db, { now: NOW })
    expect(await openCondition('over-budget', ending)).toBeDefined()
    expect(await openCondition('budget-nearly-used', nearlyEnding)).toBeDefined()
    expect(await episodes('over-budget', ended)).toHaveLength(0)

    const res = await runBudgetAlert(t.db, { now: new Date('2026-05-17T12:00:00Z') })
    expect(res.cleared).toBeGreaterThanOrEqual(2)
    const over = await episodes('over-budget', ending)
    expect(over).toHaveLength(1)
    expect(over[0]!.open).toBe(false)
    const nearly = await episodes('budget-nearly-used', nearlyEnding)
    expect(nearly).toHaveLength(1)
    expect(nearly[0]!.open).toBe(false)
    expect(await episodes('over-budget', ended)).toHaveLength(0)
  })

  it('a new month is a new key: the May episode is cleared and June\'s opens with June\'s words', async () => {
    const projectId = await createProject('BA-MONTH')
    await createBaselineAllocation(projectId, '100.00')
    await createBaselineAllocation(projectId, '100.00', '[2026-06-01T00:00:00+00,2026-07-01T00:00:00+00)')
    await recordSpend(projectId, '150.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect((await openCondition('over-budget', projectId))!.subject_key).toBe(`project:${projectId}:2026-05`)

    const quiet = await runBudgetAlert(t.db, { now: new Date('2026-06-02T12:00:00Z') })
    expect(quiet.cleared).toBeGreaterThanOrEqual(1)
    expect(await openCondition('over-budget', projectId)).toBeUndefined()

    await recordSpend(projectId, '130.00', new Date('2026-06-03T10:00:00Z'))
    const june = await runBudgetAlert(t.db, { now: new Date('2026-06-04T12:00:00Z') })
    expect(june.alertsDispatched).toBeGreaterThanOrEqual(1)
    const rows = await episodes('over-budget', projectId)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.subject_key).toBe(`project:${projectId}:2026-05`)
    expect(rows[0]!.open).toBe(false)
    expect(rows[1]!.subject_key).toBe(`project:${projectId}:2026-06`)
    expect(rows[1]!.open).toBe(true)
    expect(rows[1]!.facts.month).toBe('2026-06')
    expect(rows[1]!.facts.line).toBe('Project BA-MONTH was $30.00 over its June budget at an hourly check')
  })
})

describe('runBudgetAlert: agent run cost (C5)', () => {
  const ON = 'https://acct.blob.core.windows.net/exports'
  const FOUNDRY_AGENT = '9a1e0000-0000-4000-8000-0000000000b1'
  const MANUAL_AGENT = '9a1e0000-0000-4000-8000-0000000000b2'

  async function withSource<T>(fn: () => Promise<T>): Promise<T> {
    const before = process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    try {
      return await fn()
    } finally {
      if (before === undefined) delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
      else process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = before
    }
  }

  async function clean() {
    await t.client`DELETE FROM agent_project_link`
    await t.client`DELETE FROM agent_cost_day`
    await t.client`DELETE FROM agent`
    await t.client`DELETE FROM agent_cost_read_status`
  }

  it('counts a delivered Foundry agent day toward the cap, so a project over only with agent cost opens', async () => {
    await clean()
    const projectId = await createProject('BA-AGENT-OVER')
    await createBaselineAllocation(projectId, '100.00')
    await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY_AGENT}::uuid, 'foundry', 'acct-one', 'triage')`
    await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${FOUNDRY_AGENT}::uuid, '2026-05-10', 150, 'USD', 150, 'r')`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${FOUNDRY_AGENT}::uuid, ${projectId}::uuid, '2026-05-01')`
    await t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, '2026-05-14', '2026-05-01')`
    await withSource(() => runBudgetAlert(t.db, { now: NOW }))
    const open = await openCondition('over-budget', projectId)
    expect(open?.facts.usedUsd).toBe(150)
    await clean()
  })

  it('off: agent cost is ignored and no agent table is read', async () => {
    await clean()
    const projectId = await createProject('BA-AGENT-OFF')
    await createBaselineAllocation(projectId, '100.00')
    await recordSpend(projectId, '20.00', new Date('2026-05-10T10:00:00Z'))
    await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY_AGENT}::uuid, 'foundry', 'acct-one', 'triage')`
    await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${FOUNDRY_AGENT}::uuid, '2026-05-10', 150, 'USD', 150, 'r')`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${FOUNDRY_AGENT}::uuid, ${projectId}::uuid, '2026-05-01')`
    await runBudgetAlert(t.db, { now: NOW })
    expect(await episodes('over-budget', projectId)).toHaveLength(0)
    await clean()
  })

  it('a linked manual agent keeps an open condition open and raises no second one', async () => {
    await clean()
    const over = await createProject('BA-AGENT-KEEP')
    await createBaselineAllocation(over, '100.00')
    await recordSpend(over, '150.00', new Date('2026-05-10T10:00:00Z'))
    await runBudgetAlert(t.db, { now: NOW })
    expect((await openCondition('over-budget', over))?.open).toBe(true)

    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL_AGENT}::uuid, 'copilot-studio', 'Onboarding helper', ${regionId}::uuid)`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${MANUAL_AGENT}::uuid, ${over}::uuid, '2026-05-01')`
    const result = await withSource(() => runBudgetAlert(t.db, { now: NOW }))
    expect(result.incompleteSkipped).toBeGreaterThanOrEqual(1)
    const kept = await openCondition('over-budget', over)
    expect(kept?.open).toBe(true)
    expect(await episodes('over-budget', over)).toHaveLength(1)
    expect(kept?.facts.line).not.toContain('last hourly check')
    expect(kept?.facts.notJudgedSince).toBe(NOW.toISOString())
    expect(kept?.facts.line).toBe('Project BA-AGENT-KEEP was $50.00 over its May budget at an hourly check; later checks could not judge it, because its month total is incomplete')
    expect(kept?.facts.usedUsd).toBe(150)
    const later = new Date(NOW.getTime() + 3_600_000)
    await withSource(() => runBudgetAlert(t.db, { now: later }))
    const still = await openCondition('over-budget', over)
    expect(still?.facts.notJudgedSince).toBe(NOW.toISOString())
    expect(still?.facts.line).toBe(kept?.facts.line)
    await t.client`DELETE FROM agent_project_link`
    await runBudgetAlert(t.db, { now: later })
    const judged = await openCondition('over-budget', over)
    expect(judged?.facts.notJudgedSince).toBeUndefined()
    expect(judged?.facts.line).toBe('Project BA-AGENT-KEEP was $50.00 over its May budget at an hourly check')
    await clean()
  })
})
