import { createHash, randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { createDbClient } from './connect'
import * as schema from './schema'
import { runBudgetAlert } from '../server/workers/budget-alert'
import { runVelocityWatch } from '../server/workers/velocity-watch'
import { runConnectorHealth } from '../server/workers/connector-health'
import { runReconciliation } from '../server/workers/reconciliation'
import { currentServerDeployEnv, isDemoCapableEnv } from '../shared/env/deploy-env'

async function main() {
  const deployEnv = currentServerDeployEnv()
  if (!isDemoCapableEnv(deployEnv) && process.env.SEED_FORCE !== '1') {
    console.error(`Refusing to seed demo data on env='${deployEnv}' (not demo-capable). Set SEED_FORCE=1 to override.`)
    process.exit(1)
  }

  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL not set')
    process.exit(1)
  }

  const client = createDbClient(url, { max: 1, idle_timeout: 5 })
  const db = drizzle(client, { schema })

  const reset = process.env.SEED_RESET === 'true'

  try {
    if (reset) {
      console.warn('SEED_RESET=true — wiping pilot tables before re-seed')
      await client.unsafe(`
        TRUNCATE TABLE
          inbox_item, allocation, project_assignment, attribution_record,
          attribution_aggregate, instance_attestation_health,
          instance_attestation, actual_spend, project, project_lifecycle_policy,
          teammate_identity_map, teammate,
          org_unit, region, audit_event, sync_conflict
        RESTART IDENTITY CASCADE
      `)
    }

    const [demoRegion] = await db
      .insert(schema.region)
      .values({ code: 'demo', displayName: 'DEMO' })
      .returning()
    if (!demoRegion) throw new Error('seed: DEMO region insert failed')

    await db
      .insert(schema.projectLifecyclePolicy)
      .values({ scopeType: 'platform', scopeId: null, graceHours: 2, warnDays: 7 })
      .onConflictDoNothing()

    const [bu] = await db
      .insert(schema.orgUnit)
      .values({
        regionId: demoRegion.id,
        path: 'demo.services',
        code: 'services',
        displayName: 'DEMO Services',
        unitType: 'bu',
        isCostOwningUnit: true,
      })
      .returning()
    if (!bu) throw new Error('seed: BU insert failed')

    const teamRows = await db
      .insert(schema.orgUnit)
      .values([
        {
          regionId: demoRegion.id,
          parentId: bu.id,
          path: 'demo.services.delta',
          code: 'delta',
          displayName: 'Practice Delta',
          unitType: 'practice',
          isCostOwningUnit: true,
        },
        {
          regionId: demoRegion.id,
          parentId: bu.id,
          path: 'demo.services.echo',
          code: 'echo',
          displayName: 'Practice Echo',
          unitType: 'practice',
          isCostOwningUnit: true,
        },
        {
          regionId: demoRegion.id,
          parentId: bu.id,
          path: 'demo.services.foxtrot',
          code: 'foxtrot',
          displayName: 'Practice Foxtrot',
          unitType: 'practice',
          isCostOwningUnit: true,
        },
      ])
      .returning()
    const [teamDelta, teamEcho, teamFoxtrot] = teamRows
    if (!teamDelta || !teamEcho || !teamFoxtrot) {
      throw new Error('seed: team insert failed')
    }

    const teammateSeeds: Array<{
      email: string
      displayName: string
      teamId: string
      role: string
    }> = [
      { email: 'demo-priya.iyer@example.com', displayName: 'Priya Iyer (demo)', teamId: teamDelta.id, role: 'developer' },
      { email: 'demo-jason.wu@example.com', displayName: 'Jason Wu (demo)', teamId: teamDelta.id, role: 'developer' },
      { email: 'demo-anil.verma@example.com', displayName: 'Anil Verma (demo)', teamId: teamEcho.id, role: 'manager' },
      { email: 'demo-mei.tanaka@example.com', displayName: 'Mei Tanaka (demo)', teamId: teamEcho.id, role: 'developer' },
      { email: 'demo-liam.osullivan@example.com', displayName: "Liam O'Sullivan (demo)", teamId: teamFoxtrot.id, role: 'developer' },
      { email: 'demo-aarti.shah@example.com', displayName: 'Aarti Shah (demo)', teamId: teamFoxtrot.id, role: 'developer' },
      { email: 'demo-lena.park@example.com', displayName: 'Lena Park (demo)', teamId: bu.id, role: 'admin' },
      { email: 'demo-mara.holloway@example.com', displayName: 'Mara Holloway (demo)', teamId: bu.id, role: 'developer' },
      { email: 'demo-owen.cole@example.com', displayName: 'Owen Cole (demo)', teamId: bu.id, role: 'developer' },
    ]

    const teammates = await db
      .insert(schema.teammate)
      .values(
        teammateSeeds.map((t) => ({
          entraOid: `oid-${t.email.split('@')[0]}`,
          email: t.email,
          displayName: t.displayName,
          role: t.role,
          regionId: demoRegion.id,
          orgUnitId: t.teamId,
          signedInAt: sql`now()`,
        })),
      )
      .returning()

    const projectSeeds = [
      { code: 'CSL-AII', displayName: 'Contoso League · AI Insights', cou: teamDelta.id, type: 'billable' },
      { code: 'CSL-DRP', displayName: 'Contoso League · Data Replatform', cou: teamDelta.id, type: 'billable' },
      { code: 'NWB-CIB', displayName: 'Northwind Bank · CIB Modernise', cou: teamEcho.id, type: 'billable' },
      { code: 'NWB-RDM', displayName: 'Northwind Bank · Risk Data Mart', cou: teamEcho.id, type: 'billable' },
      { code: 'WGB-PMG', displayName: 'Woodgrove Bank · Payments Migration', cou: teamFoxtrot.id, type: 'billable' },
      { code: 'WGB-AGT', displayName: 'Woodgrove Bank · Agent Pilot', cou: teamFoxtrot.id, type: 'pursuit' },
      { code: 'INT-PLT', displayName: 'Internal · Platform Team', cou: bu.id, type: 'internal' },
      { code: 'INT-COE', displayName: 'Internal · AI CoE', cou: bu.id, type: 'internal' },
    ]
    const projects = await db
      .insert(schema.project)
      .values(
        projectSeeds.map((p) => ({
          code: p.code,
          codeHash: sha256Hex(p.code),
          displayName: p.displayName,
          type: p.type,
          regionId: demoRegion.id,
          costOwningUnitId: p.cou,
          isAuthorised: true,
          isOnboarded: true,
        })),
      )
      .returning()

    const realRegions = await seedRealRegions(db)
    console.warn(`Real regions seeded clean: ${realRegions.join(', ')}`)

    await client.unsafe(`
      INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode, billing, api_kind, notes)
      VALUES
        ('anthropic', '6591f783-f5bc-43b1-b680-ec53a33b236c', 'Demo (Claude org)', 'indicative', 'tracked', 'claude-code-admin',
         'Telemetry-only demo org — no admin key, excluded from reconciliation.'),
        ('github', 'acme-appdev', 'Acme AppDev (GitHub)', 'indicative', 'tracked', NULL,
         'Example of the ~11 Insight GitHub orgs; reconciled once a usage token is registered.')
      ON CONFLICT (provider, (lower(external_org_id))) DO NOTHING
    `)

    await client.unsafe(`
      INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, billing, credential_secret_name, notes)
      VALUES
        ('github', 'acme-partner-demo', 'Acme Partner Demo (GitHub Enterprise)', 'reconciled', 'tracked', 'partner-demo',
         'NFR/demo enterprise; Copilot AI-credit reconciliation via the manage_billing PAT. Spend is indicative (demo orgs).')
      -- why(perf): external ids are stored lowercase and the conflict target must match the (provider, lower(external_id)) expression index.
      ON CONFLICT (provider, (lower(external_id))) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        reconciliation_mode = EXCLUDED.reconciliation_mode,
        billing = EXCLUDED.billing,
        credential_secret_name = EXCLUDED.credential_secret_name,
        notes = EXCLUDED.notes
    `)

    await client.unsafe(`
      INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version)
      VALUES
        ('90000000-0000-4000-8000-000000000001', 'anthropic:claude-code',
         '[2026-01-01, 2099-01-01)'::tstzrange, 'list',
         '{"source": "pilot-placeholder"}'::jsonb, 1)
      ON CONFLICT DO NOTHING;

      INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes)
      VALUES
        ('90000000-0000-4000-8000-000000000001', 'input',       1000000, 3.00,  NULL, 'Sonnet input placeholder'),
        ('90000000-0000-4000-8000-000000000001', 'output',      1000000, 15.00, NULL, 'Sonnet output placeholder'),
        ('90000000-0000-4000-8000-000000000001', 'cache-read',  1000000, 0.30,  NULL, 'placeholder'),
        ('90000000-0000-4000-8000-000000000001', 'cache-write', 1000000, 3.75,  NULL, 'placeholder')
      ON CONFLICT DO NOTHING;

      INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes)
      VALUES
        ('90000000-0000-4000-8000-000000000001', 'input',       1000000, 5.00,  'claude-opus-4-8', 'Opus 4.x list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'output',      1000000, 25.00, 'claude-opus-4-8', 'Opus 4.x list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'cache-read',  1000000, 0.50,  'claude-opus-4-8', 'Opus 4.x — 0.1× input'),
        ('90000000-0000-4000-8000-000000000001', 'cache-write', 1000000, 6.25,  'claude-opus-4-8', 'Opus 4.x — 1.25× input (5m TTL)'),

        ('90000000-0000-4000-8000-000000000001', 'input',       1000000, 5.00,  'claude-opus-4-7', 'Opus 4.x list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'output',      1000000, 25.00, 'claude-opus-4-7', 'Opus 4.x list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'cache-read',  1000000, 0.50,  'claude-opus-4-7', 'Opus 4.x — 0.1× input'),
        ('90000000-0000-4000-8000-000000000001', 'cache-write', 1000000, 6.25,  'claude-opus-4-7', 'Opus 4.x — 1.25× input (5m TTL)'),

        ('90000000-0000-4000-8000-000000000001', 'input',       1000000, 5.00,  'claude-opus-4-6', 'Opus 4.x list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'output',      1000000, 25.00, 'claude-opus-4-6', 'Opus 4.x list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'cache-read',  1000000, 0.50,  'claude-opus-4-6', 'Opus 4.x — 0.1× input'),
        ('90000000-0000-4000-8000-000000000001', 'cache-write', 1000000, 6.25,  'claude-opus-4-6', 'Opus 4.x — 1.25× input (5m TTL)'),

        ('90000000-0000-4000-8000-000000000001', 'input',       1000000, 3.00,  'claude-sonnet-4-6', 'Sonnet 4.6 list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'output',      1000000, 15.00, 'claude-sonnet-4-6', 'Sonnet 4.6 list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'cache-read',  1000000, 0.30,  'claude-sonnet-4-6', 'Sonnet 4.6 — 0.1× input'),
        ('90000000-0000-4000-8000-000000000001', 'cache-write', 1000000, 3.75,  'claude-sonnet-4-6', 'Sonnet 4.6 — 1.25× input (5m TTL)'),

        ('90000000-0000-4000-8000-000000000001', 'input',       1000000, 1.00,  'claude-haiku-4-5', 'Haiku 4.5 list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'output',      1000000, 5.00,  'claude-haiku-4-5', 'Haiku 4.5 list — 2026-06'),
        ('90000000-0000-4000-8000-000000000001', 'cache-read',  1000000, 0.10,  'claude-haiku-4-5', 'Haiku 4.5 — 0.1× input'),
        ('90000000-0000-4000-8000-000000000001', 'cache-write', 1000000, 1.25,  'claude-haiku-4-5', 'Haiku 4.5 — 1.25× input (5m TTL)')
      ON CONFLICT DO NOTHING;
    `)

    await client.unsafe(`
      INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric)
      VALUES
        ('velocity.spike_threshold',        'platform', NULL, 0.25),
        ('reconciliation.gap_threshold',    'platform', NULL, 0.1),
        ('reconciliation.epsilon_usd',      'platform', NULL, 0.01),
        ('reconciliation.lag_buffer_hours', 'platform', NULL, 48),
        ('placement.default_unit_warn_threshold', 'platform', NULL, 20),
        ('projects.pm_own_region_only',     'platform', NULL, 0),
        ('work.assistant_source',           'platform', NULL, 0),
        ('work.detection_source',           'platform', NULL, 0)
      ON CONFLICT DO NOTHING
    `)

    await client.unsafe(`
      INSERT INTO governance_cutover_state (id, status) VALUES (1, 'not_started')
      ON CONFLICT DO NOTHING
    `)

    const assignmentSeeds: Array<{ projectCode: string; email: string; role?: 'manager' | 'member' }> = [
      { projectCode: 'CSL-AII', email: 'demo-priya.iyer@example.com', role: 'manager' },
      { projectCode: 'CSL-DRP', email: 'demo-priya.iyer@example.com' },
      { projectCode: 'INT-PLT', email: 'demo-priya.iyer@example.com' },
      { projectCode: 'CSL-AII', email: 'demo-jason.wu@example.com' },
      { projectCode: 'CSL-DRP', email: 'demo-jason.wu@example.com' },
      { projectCode: 'NWB-CIB', email: 'demo-anil.verma@example.com' },
      { projectCode: 'NWB-RDM', email: 'demo-anil.verma@example.com' },
      { projectCode: 'NWB-CIB', email: 'demo-mei.tanaka@example.com' },
      { projectCode: 'WGB-PMG', email: 'demo-liam.osullivan@example.com' },
      { projectCode: 'WGB-AGT', email: 'demo-aarti.shah@example.com' },
    ]
    const projectByCode = new Map(projects.map((p) => [p.code, p]))
    const teammateByEmail = new Map(teammates.map((t) => [t.email, t]))
    const assignmentRows = assignmentSeeds
      .map((a) => {
        const proj = projectByCode.get(a.projectCode)
        const tm = teammateByEmail.get(a.email)
        if (!proj || !tm) return null
        return {
          projectId: proj.id,
          teammateId: tm.id,
          effective: '[2026-03-01T00:00:00+00,)',
          role: a.role ?? 'member',
          source: 'seed',
          isPinned: true,
        }
      })
      .filter((r): r is NonNullable<typeof r> => r !== null)
    await db.insert(schema.projectAssignment).values(assignmentRows)

    const owen = teammateByEmail.get('demo-owen.cole@example.com')
    if (owen) {
      await db.insert(schema.couOwner).values([
        { orgUnitId: teamDelta.id, teammateId: owen.id },
        { orgUnitId: teamEcho.id, teammateId: owen.id },
      ])
    }

    const mara = teammateByEmail.get('demo-mara.holloway@example.com')
    if (mara) {
      await db.insert(schema.reportAccessGrant).values([
        { teammateId: mara.id, permission: 'operational', grantedBy: null },
        { teammateId: mara.id, permission: 'finance', grantedBy: null },
      ])
    }

    const [allocEvent1, allocEvent2, allocEvent3] = await db
      .insert(schema.auditEvent)
      .values([
        { eventType: 'allocation-created', actorSystem: 'seed', payload: { note: 'seed' } },
        { eventType: 'allocation-created', actorSystem: 'seed', payload: { note: 'seed' } },
        { eventType: 'allocation-created', actorSystem: 'seed', payload: { note: 'seed' } },
      ])
      .returning()
    if (!allocEvent1 || !allocEvent2 || !allocEvent3) {
      throw new Error('seed: allocation audit-event insert failed')
    }

    const [proj1, proj2, proj3] = projects
    if (!proj1 || !proj2 || !proj3) throw new Error('seed: project rows missing')

    const now = new Date()
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    const currentMonthEffective = `[${monthStart.toISOString()},${nextMonthStart.toISOString()})`
    const [allocEvent4] = await db
      .insert(schema.auditEvent)
      .values([{ eventType: 'allocation-created', actorSystem: 'seed', payload: { note: 'seed-current' } }])
      .returning()
    if (!allocEvent4) throw new Error('seed: allocation audit-event insert failed')

    await db.insert(schema.allocation).values([
      {
        scopeType: 'project',
        scopeId: proj1.id,
        budgetUsd: '12500.00',
        effective: '[2026-05-01T00:00:00+00,2026-06-01T00:00:00+00)',
        allocationKind: 'baseline',
        auditEventId: allocEvent1.id,
      },
      {
        scopeType: 'project',
        scopeId: proj1.id,
        budgetUsd: '12500.00',
        effective: currentMonthEffective,
        allocationKind: 'baseline',
        auditEventId: allocEvent4.id,
      },
      {
        scopeType: 'project',
        scopeId: proj2.id,
        budgetUsd: '4200.00',
        effective: '[2026-05-01T00:00:00+00,2026-06-01T00:00:00+00)',
        allocationKind: 'baseline',
        auditEventId: allocEvent2.id,
      },
      {
        scopeType: 'project',
        scopeId: proj3.id,
        budgetUsd: '8800.00',
        effective: '[2026-05-01T00:00:00+00,2026-06-01T00:00:00+00)',
        allocationKind: 'baseline',
        auditEventId: allocEvent3.id,
      },
    ])

    const priya = teammates.find((t) => t.email === 'demo-priya.iyer@example.com')
    const anil = teammates.find((t) => t.email === 'demo-anil.verma@example.com')
    if (!priya || !anil) throw new Error('seed: producer-input teammates missing')

    const ANTHROPIC_RATE_CARD_ID = '90000000-0000-4000-8000-000000000001'
    const RATE_CARD_VERSION = 1

    const currentWeekStart = isoWeekStartUtc(now)

    const priyaVelocityEvents: Array<{ when: Date; cost: number }> = [
      { when: addDaysUtc(addWeeksUtc(currentWeekStart, -4), 2), cost: 98 },
      { when: addDaysUtc(addWeeksUtc(currentWeekStart, -3), 2), cost: 96 },
      { when: addDaysUtc(addWeeksUtc(currentWeekStart, -2), 2), cost: 110 },
      { when: addDaysUtc(addWeeksUtc(currentWeekStart, -1), 2), cost: 105 },
      { when: addDaysUtc(currentWeekStart, 2), cost: 145 },
    ]
    for (const ev of priyaVelocityEvents) {
      await insertSpendRecord(db, {
        teammate: priya,
        project: proj2,
        regionId: demoRegion.id,
        orgUnitId: teamDelta.id,
        costOwningUnitId: teamDelta.id,
        rateCardId: ANTHROPIC_RATE_CARD_ID,
        rateCardVersion: RATE_CARD_VERSION,
        costUsd: ev.cost,
        tsEvent: ev.when,
      })
    }

    await insertSpendRecord(db, {
      teammate: anil,
      project: proj1,
      regionId: demoRegion.id,
      orgUnitId: teamDelta.id,
      costOwningUnitId: teamDelta.id,
      rateCardId: ANTHROPIC_RATE_CARD_ID,
      rateCardVersion: RATE_CARD_VERSION,
      costUsd: 12710,
      tsEvent: latestOf(addDaysUtc(currentWeekStart, 1), addDaysUtc(monthStart, 1)),
    })

    await db.insert(schema.syncConflict).values({
      connectorId: 'Pathway · APAC',
      targetTable: 'project',
      targetPk: proj3.id,
      manualRowSnapshot: { costOwningUnit: 'MED · Retail risk' },
      syncRowPayload: { costOwningUnit: 'MED · Risk Analytics' },
      resolution: 'pending',
    })

    const reconDates = [
      addDaysUtc(monthStart, 4),
      addDaysUtc(monthStart, 10),
      addDaysUtc(monthStart, 16),
      addDaysUtc(monthStart, 22),
    ]
    const reconAmounts = [200, 180, 175, 145]
    await db.insert(schema.actualSpend).values(
      reconDates.map((d, i) => ({
        teammateId: priya.id,
        date: d.toISOString().slice(0, 10),
        tool: 'claude-code',
        inputTokens: 50_000n,
        outputTokens: 12_000n,
        costUsd: reconAmounts[i]!.toFixed(6),
      })),
    )

    const budgetResult = await runBudgetAlert(db)
    const velocityResult = await runVelocityWatch(db)
    const connectorResult = await runConnectorHealth(db)
    const reconResult = await runReconciliation(db)

    const inboxCountRows = (await client.unsafe(`
      SELECT COUNT(*)::text AS inbox_count FROM inbox_item
    `)) as Array<{ inbox_count: string }>
    const inboxCount = inboxCountRows[0]?.inbox_count ?? '0'

    process.stdout.write(
      `Seed complete: 1 region + 1 BU + ${teamRows.length} teams + ${teammates.length} teammates (incl. 2 demo personas) + ${projects.length} projects + 3 allocations\n`,
    )
    process.stdout.write(
      `Producer pass: budget-alert dispatched=${budgetResult.alertsDispatched}, ` +
        `velocity-watch dispatched=${velocityResult.alertsDispatched}, ` +
        `connector-health dispatched=${connectorResult.alertsDispatched}, ` +
        `reconciliation flagged=${reconResult.gapsFlagged} → ${inboxCount} inbox_item rows\n`,
    )
  } finally {
    await client.end({ timeout: 5 })
  }
}

interface SpendRecordInput {
  teammate: { id: string; email: string }
  project: { id: string; code: string }
  regionId: string
  orgUnitId: string
  costOwningUnitId: string
  rateCardId: string
  rateCardVersion: number
  costUsd: number
  tsEvent: Date
}

async function insertSpendRecord(
  db: ReturnType<typeof drizzle<typeof schema>>,
  input: SpendRecordInput,
): Promise<void> {
  const instanceId = randomUUID()
  const tokenHash = createHash('sha256')
    .update(`${input.teammate.email}:${input.project.code}:${instanceId}`)
    .digest('hex')
  await db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: `oid-${input.teammate.email.split('@')[0]}`,
    principalEmail: input.teammate.email,
    teammateId: input.teammate.id,
    projectCodeHash: sha256Hex(input.project.code),
    rawProjectCode: input.project.code,
    tool: 'claude-code',
    sessionTokenHash: tokenHash,
    tsStart: input.tsEvent,
    regionId: input.regionId,
    orgUnitId: input.orgUnitId,
    costOwningUnitId: input.costOwningUnitId,
  })
  await db.insert(schema.attributionRecord).values({
    instanceId,
    teammateId: input.teammate.id,
    projectId: input.project.id,
    regionId: input.regionId,
    orgUnitId: input.orgUnitId,
    costOwningUnitId: input.costOwningUnitId,
    tool: 'claude-code',
    model: 'claude-opus-4-1',
    tokenType: 'output',
    tokens: 1000n,
    costUsd: input.costUsd.toFixed(6),
    rateCardId: input.rateCardId,
    rateCardVersion: input.rateCardVersion,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: input.tsEvent,
  })
}

function isoWeekStartUtc(d: Date): Date {
  const day = d.getUTCDay()
  const offset = (day + 6) % 7
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset, 0, 0, 0, 0),
  )
}

function addWeeksUtc(d: Date, weeks: number): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 7 * weeks, 0, 0, 0, 0),
  )
}

function addDaysUtc(d: Date, days: number): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, 12, 0, 0, 0),
  )
}

function latestOf(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

interface DrizzleLike {
  insert: (table: unknown) => {
    values: (rows: unknown) => { returning: () => Promise<Array<{ id: string }>> }
  }
}

async function seedRealRegions(db: DrizzleLike): Promise<string[]> {
  const dbA = db as unknown as {
    insert: (table: unknown) => {
      values: (rows: unknown) => { returning: () => Promise<Array<{ id: string }>> }
    }
  }
  const regions = [
    { code: 'apac', displayName: 'APAC' },
    { code: 'emea', displayName: 'EMEA' },
    { code: 'north-america', displayName: 'North America' },
  ]
  const seeded: string[] = []
  for (const r of regions) {
    const [region] = await dbA
      .insert(schema.region)
      .values({ code: r.code, displayName: r.displayName })
      .returning()
    if (!region) throw new Error(`seed: ${r.code} region insert failed`)
    await dbA
      .insert(schema.orgUnit)
      .values({
        regionId: region.id,
        path: r.code.replace(/-/g, '_'),
        code: 'default',
        displayName: `${r.displayName} (default)`,
        unitType: 'bu',
        isCostOwningUnit: true,
      })
      .returning()
    seeded.push(r.displayName)
  }
  return seeded
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
