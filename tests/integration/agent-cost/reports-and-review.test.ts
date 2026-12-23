// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import { resolveServerClock } from '../../../shared/reports/clock'
import { resetReportCache } from '../../../server/reporting/report-cache'
import { batchedReads } from '../../../server/db/batched-reads'
import { loadProjectOutlook } from '../../../server/projects/outlook-load'
import { fetchProjectMonthlyBudgets } from '../../../server/usage/project-agent-reads'
import { fetchAgentTotalsForProjects } from '../../../server/agent-cost/project-agent-totals'
import { fetchProjectAgentCost } from '../../../server/agent-cost/project-agent-cost'
import type { Session } from '../../../server/utils/auth'
import projectReport from '../../../server/api/v1/reports/project/[code].get'
import reportAgents from '../../../server/api/v1/reports/project/[code]/agents.get'
import type { ProjectAgentsResponse } from '../../../shared/agent-cost/project-section'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const FOUNDRY = U(0xc1)
const MANUAL = U(0xc2)
const NOW = '2026-08-11T12:00:00.000Z'
const ON = 'https://acct.blob.core.windows.net/exports'
const INSTANCE = randomUUID()
const M365_DAY = '2026-08-09'

let t: TestDb
let regionId = ''
let unitId = ''
let reporter = ''
let plainDev = ''
let projP = ''
let projM = ''
let projB = ''

const sess = (id: string, role: string): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: id, role, regionId, orgPath: 'rvf', issuedAt: new Date().toISOString() }) as unknown as Session

function ev(who: Session, code: string, query = '') {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, unknown> = {}
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code }, serverClock: resolveServerClock(new Date(NOW)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450', origin: 'http://localhost:3450' } },
      res: {
        statusCode: 200,
        getHeader: (k: string) => headers[k.toLowerCase()],
        setHeader: (k: string, v: unknown) => {
          headers[k.toLowerCase()] = v
        },
        removeHeader: (k: string) => {
          headers[k.toLowerCase()] = undefined
        },
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as never, who)
  return e as never
}

type BudgetBlock = { window_cost_usd: string; dollars_incomplete?: string; agent_cost_usd?: string }
const report = async (who: Session, code: string) => {
  resetReportCache()
  return (await (projectReport as (e: never) => Promise<{ budget: BudgetBlock }>)(ev(who, code, 'month=2026-08'))) as { budget: BudgetBlock }
}
const agentsRoute = (who: Session, code: string) => (reportAgents as (e: never) => Promise<ProjectAgentsResponse>)(ev(who, code))
const statusOf = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { statusCode?: number }) => e.statusCode ?? 500,
  )

async function mkProject(code: string): Promise<string> {
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, 'billable', ${regionId}::uuid, ${unitId}::uuid, '2026-03-01T08:00:00Z') RETURNING id::text AS id`
  return p!.id
}

async function allocate(project: string, usd: number, range: string, kind: 'baseline' | 'top-up') {
  const [evt] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, subject_kind, subject_id, payload) VALUES ('allocation-created', 'project', ${project}::uuid, '{}'::jsonb) RETURNING id::text AS id`
  await t.client`INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${project}::uuid, NULL, ${usd}, ${range}::tstzrange, ${kind}, ${evt!.id}::uuid)`
}

async function spend(project: string, at: string, usd: string) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE,
    claudeSessionId: `conv-${randomUUID().slice(0, 8)}`,
    teammateId: plainDev,
    projectId: project,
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
    activity: 'development',
  })
}

const status = (through: string) =>
  t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, ${through}::date, '2026-08-01')
           ON CONFLICT (id) DO UPDATE SET delivered_through = EXCLUDED.delivered_through`
const link = (agent: string, project: string, from: string) =>
  t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${agent}::uuid, ${project}::uuid, ${from}::date)`
const costDay = (agent: string, d: string, usd: number) =>
  t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${agent}::uuid, ${d}::date, ${usd}, 'USD', ${usd}, 'r')`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
  const [r] = await c<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('rvf', 'RVF') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await c<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'rvf', 'rvf', 'RVF', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  const mate = async (n: number, role: string) => {
    await c`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
      VALUES (${U(n)}::uuid, ${'oid-' + n}, ${n + '@x.test'}, ${'Name ' + n}, ${regionId}::uuid, ${unitId}::uuid, ${role}, now())`
    return U(n)
  }
  reporter = await mate(0x11, 'platform-admin')
  plainDev = await mate(0x12, 'developer')
  await grantReportAccess(c, reporter)
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-18', teammateId: plainDev, projectCodeHash: 'h-RV-P', rawProjectCode: 'RV-P', tool: 'claude-code',
    sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date('2026-05-01T00:00:00Z'), regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })
  projP = await mkProject('RV-P')
  await spend(projP, '2026-08-05T10:00:00Z', '100.000000')
  await allocate(projP, 1000, '[2026-01-01T00:00:00Z,2099-01-01T00:00:00Z)', 'baseline')

  projM = await mkProject('RV-M')
  await allocate(projM, 1000, '[2026-01-01T00:00:00Z,2099-01-01T00:00:00Z)', 'baseline')
  await c`INSERT INTO m365_user_day (day, state) VALUES (${M365_DAY}::date, 'complete')`
  await c`INSERT INTO m365_person_day (teammate_id, day, credits, region_id, org_unit_id, cost_owning_unit_id) VALUES
          (${plainDev}::uuid, ${M365_DAY}::date, 3000, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
  await c`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, overrun) VALUES
          (${plainDev}::uuid, ${M365_DAY}::date, 'done', 3000, ARRAY['oid-18'], false)`
  await c`INSERT INTO m365_session (id, teammate_id, day, ms_row_id, credits, first_at, last_at, project_id, project_basis) VALUES
          (${U(0xe1)}::uuid, ${plainDev}::uuid, ${M365_DAY}::date, 'r1', 3000, ${`${M365_DAY}T09:00:00Z`}::timestamptz, ${`${M365_DAY}T10:00:00Z`}::timestamptz, ${projM}::uuid, 'person-tag')`

  projB = await mkProject('RV-B')
  await allocate(projB, 300, '[2026-06-01T00:00:00Z,2026-09-01T00:00:00Z)', 'baseline')
  await allocate(projB, 100, '[2026-07-01T00:00:00Z,2026-08-01T00:00:00Z)', 'top-up')
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM agent_project_link`
  await t.client`DELETE FROM agent_cost_day`
  await t.client`DELETE FROM agent`
  await t.client`DELETE FROM agent_cost_read_status`
  await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY}::uuid, 'foundry', 'acct-one', 'triage')`
  await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL}::uuid, 'copilot-studio', 'Onboarding helper', ${regionId}::uuid)`
  resetReportCache()
})

afterEach(() => {
  delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
})

describe('the reports project page and agent run cost', () => {
  it('off: byte-identical to a page with no agent data, even with agents linked', async () => {
    const before = JSON.stringify(await report(sess(reporter, 'platform-admin'), 'RV-P'))
    await link(FOUNDRY, projP, '2026-08-01')
    await link(MANUAL, projP, '2026-08-01')
    await costDay(FOUNDRY, '2026-08-05', 40)
    await status('2026-08-10')
    const after = JSON.stringify(await report(sess(reporter, 'platform-admin'), 'RV-P'))
    expect(after).toBe(before)
    expect(JSON.parse(after).budget.window_cost_usd).toBe('100.00')
    expect(JSON.parse(after).budget).not.toHaveProperty('agent_cost_usd')
  })

  it('on: the agent run cost is in the window cost, and a complete total says nothing is missing', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(FOUNDRY, projP, '2026-08-01')
    await costDay(FOUNDRY, '2026-08-05', 40)
    await status('2026-08-10')
    const { budget } = await report(sess(reporter, 'platform-admin'), 'RV-P')
    expect(budget.window_cost_usd).toBe('140.00')
    expect(budget.agent_cost_usd).toBe('40.00')
    expect(budget.dollars_incomplete).toBeUndefined()
  })

  it('on: a linked manual agent, even one linked today, makes the total incomplete', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(MANUAL, projP, '2026-08-11')
    await status('2026-08-10')
    const { budget } = await report(sess(reporter, 'platform-admin'), 'RV-P')
    expect(budget.dollars_incomplete).toContain('Onboarding helper: no per-agent figure')
  })
})

describe('the reports agent section route', () => {
  it('admits a report grant, refuses a user with none, and is 404 when the source is off or nothing is linked', async () => {
    await link(FOUNDRY, projP, '2026-08-01')
    await costDay(FOUNDRY, '2026-08-05', 40)
    await status('2026-08-10')
    expect(await statusOf(agentsRoute(sess(reporter, 'platform-admin'), 'RV-P'))).toBe(404)

    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    const out = await agentsRoute(sess(reporter, 'platform-admin'), 'RV-P')
    expect(out.project.code).toBe('RV-P')
    expect(out.months.at(-1)).toMatchObject({ month: '2026-08', run_usd: '40.00' })
    expect(await statusOf(agentsRoute(sess(plainDev, 'developer'), 'RV-P'))).toBe(403)
    expect(await statusOf(agentsRoute(sess(reporter, 'platform-admin'), 'RV-M'))).toBe(404)
  })
})

describe('an agent linked today', () => {
  it('marks the totals incomplete although no cost row can exist for today yet', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(MANUAL, projP, '2026-08-11')
    await status('2026-08-10')
    const totals = await fetchAgentTotalsForProjects(t.db, [projP], '2026-08-01', '2026-08-11', '2026-08-10')
    expect(totals.get(projP)!.incomplete).toEqual([{ reason: 'manual-agent', detail: { agents: [{ name: 'Onboarding helper', kind: 'copilot-studio' }] } }])
    const read = await fetchProjectAgentCost(t.db, projP, '2026-08-01', '2026-08-10', '2026-08-10', '2026-08-11')
    expect(read.incomplete.map((r) => r.reason)).toEqual(['manual-agent'])
    const without = await fetchProjectAgentCost(t.db, projP, '2026-08-01', '2026-08-10', '2026-08-10')
    expect(without.agents).toEqual([])
  })

  it('makes the outlook incomplete: no budget percentage, no forecast', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(MANUAL, projP, '2026-08-11')
    await status('2026-08-10')
    const o = await loadProjectOutlook(batchedReads(t.db), { id: projP, code: 'RV-P', display_name: 'RV-P name', region_id: regionId }, resolveServerClock(new Date(NOW)), null)
    expect(o.used_pct).toBeNull()
    expect(o.forecast_end_usd).toBeNull()
    expect(o.incomplete_reasons?.[0]).toContain('Onboarding helper: no per-agent figure')
  })
})

describe('the outlook with the source off', () => {
  it('states no status or forecast for a project with an unpriced Microsoft month (rule D11), and nothing from agents', async () => {
    const clock = resolveServerClock(new Date(NOW))
    const project = { id: projM, code: 'RV-M', display_name: 'RV-M name', region_id: regionId }
    const o = await loadProjectOutlook(batchedReads(t.db), project, clock, null)
    expect(o.dollars_incomplete).toBe('dollars incomplete: no credit price for 2026-08')
    expect(o.used_pct).toBeNull()
    expect(o.forecast_end_usd).toBeNull()
    expect(o.budget_request_prefill).toBeNull()
    expect(o.sentence).toContain('incomplete')
    for (const key of ['incomplete_reasons', 'agents_linked', 'parts', 'agent_still_filling']) expect(o).not.toHaveProperty(key)

    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    const on = await loadProjectOutlook(batchedReads(t.db), project, clock, null)
    expect(on.used_pct).toBeNull()
    expect(on.forecast_end_usd).toBeNull()
    expect(on).not.toHaveProperty('incomplete_reasons')
  })
})

describe('monthly budgets of an allocation that spans months', () => {
  it('gives every month the full amount of each allocation that overlaps it, with no share by days', async () => {
    const m = await fetchProjectMonthlyBudgets(t.db, projB, '2026-05', '2026-09')
    expect(Object.fromEntries(m)).toEqual({ '2026-05': 0, '2026-06': 300, '2026-07': 400, '2026-08': 300, '2026-09': 0 })
  })

  it('counts a $1,000 baseline from 16 Jun to 31 Dec as $1,000 in each month from June to December, an open one in every month, and an empty one in none', async () => {
    const id = await mkProject('RV-MONTHLY')
    await allocate(id, 1000, '[2026-06-16T00:00:00Z,2027-01-01T00:00:00Z)', 'baseline')
    await allocate(id, 200, 'empty', 'top-up')
    const m = await fetchProjectMonthlyBudgets(t.db, id, '2026-05', '2027-01')
    expect(Object.fromEntries(m)).toEqual({
      '2026-05': 0, '2026-06': 1000, '2026-07': 1000, '2026-08': 1000, '2026-09': 1000, '2026-10': 1000, '2026-11': 1000, '2026-12': 1000, '2027-01': 0,
    })
    const open = await mkProject('RV-OPEN')
    await allocate(open, 250, '[2026-11-20T00:00:00Z,)', 'baseline')
    expect(Object.fromEntries(await fetchProjectMonthlyBudgets(t.db, open, '2026-10', '2027-02'))).toEqual({ '2026-10': 0, '2026-11': 250, '2026-12': 250, '2027-01': 250, '2027-02': 250 })
  })

  it('counts one baseline a month, the one set last: $1,000 changed to $1,500 from 15 May makes May $1,500, and $50 then $50 makes $50', async () => {
    const changed = await mkProject('RV-CHANGED')
    await allocate(changed, 1000, '[2026-04-01T00:00:00Z,2026-05-15T00:00:00Z)', 'baseline')
    await allocate(changed, 1500, '[2026-05-15T00:00:00Z,2026-07-01T00:00:00Z)', 'baseline')
    await allocate(changed, 100, '[2026-05-20T00:00:00Z,2026-06-01T00:00:00Z)', 'top-up')
    expect(Object.fromEntries(await fetchProjectMonthlyBudgets(t.db, changed, '2026-04', '2026-07'))).toEqual({ '2026-04': 1000, '2026-05': 1600, '2026-06': 1500, '2026-07': 0 })
    const same = await mkProject('RV-SAME')
    await allocate(same, 50, '[2026-05-01T00:00:00Z,2026-05-15T00:00:00Z)', 'baseline')
    await allocate(same, 50, '[2026-05-15T00:00:00Z,2026-06-01T00:00:00Z)', 'baseline')
    expect(Object.fromEntries(await fetchProjectMonthlyBudgets(t.db, same, '2026-05', '2026-05'))).toEqual({ '2026-05': 50 })
  })
})
