// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import { createCapturingDb } from '../volume/harness'
import outlookHandler from '../../../server/api/v1/me/projects/[code]/outlook.get'
import agentsHandler from '../../../server/api/v1/me/projects/[code]/agents.get'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'
import type { ProjectAgentsResponse } from '../../../shared/agent-cost/project-section'

const hoisted = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('../../../server/db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/db/index')>()
  return { ...actual, getDb: () => hoisted.db ?? actual.getDb() }
})

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const DEV = U(1)
const OUTSIDER = U(4)
const FOUNDRY = U(0xa1)
const MANUAL = U(0xa3)
const NOW = '2026-08-11T12:00:00Z'
const ON = 'https://acct.blob.core.windows.net/exports'
const INSTANCE = randomUUID()

let t: TestDb
let regionId = ''
let unitId = ''
let withAgents = ''
let withAgentsId = ''
let plain = ''

const session = (id: string): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: id, role: 'developer', regionId, orgPath: 'bra', issuedAt: new Date().toISOString() }) as unknown as Session

function ev(who: string, code: string, path: string) {
  const e = {
    method: 'GET',
    path,
    context: { params: { code }, serverClock: resolveServerClock(new Date(NOW)) },
    node: {
      req: { method: 'GET', url: '/x', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450', cookie: '' } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, session(who))
  return e as never
}
const outlook = (who: string, code: string) => (outlookHandler as (e: never) => Promise<ProjectOutlookResponse>)(ev(who, code, `/api/v1/me/projects/${code}/outlook`))
const agents = (who: string, code: string) => (agentsHandler as (e: never) => Promise<ProjectAgentsResponse>)(ev(who, code, `/api/v1/me/projects/${code}/agents`))
async function statusOf(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? 500
  }
}

async function mkProject(code: string): Promise<string> {
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, 'billable', ${regionId}::uuid, ${unitId}::uuid, '2026-03-01T08:00:00Z') RETURNING id::text AS id`
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${p!.id}::uuid, ${DEV}::uuid, '[2026-01-01T00:00:00Z,)', 'member')`
  const [evt] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, subject_kind, subject_id, payload) VALUES ('allocation-created', 'project', ${p!.id}::uuid, '{}'::jsonb) RETURNING id::text AS id`
  await t.client`INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${p!.id}::uuid, NULL, 1000, '[2026-01-01T00:00:00Z,2099-01-01T00:00:00Z)', 'baseline', ${evt!.id}::uuid)`
  return p!.id
}

async function spend(projectId: string, at: string, usd: string, activity: string | null) {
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
    activity,
  })
}

const status = (through: string) =>
  t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, ${through}::date, '2026-08-01')
           ON CONFLICT (id) DO UPDATE SET delivered_through = EXCLUDED.delivered_through`
const link = (agent: string, project: string) =>
  t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${agent}::uuid, ${project}::uuid, '2026-08-01')`
const day = (agent: string, d: string, usd: number) =>
  t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${agent}::uuid, ${d}::date, ${usd}, 'USD', ${usd}, 'r')`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('acp', 'ACP') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'bra', 'default', 'BRA', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const id of [DEV, OUTSIDER]) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
      VALUES (${id}::uuid, ${'oid-' + id}, ${id + '@x.test'}, ${'Name ' + id.slice(-2)}, ${regionId}::uuid, ${unitId}::uuid, 'developer', now())`
  }
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: `oid-${DEV}`, teammateId: DEV, projectCodeHash: 'h-AGP', rawProjectCode: 'AGP', tool: 'claude-code',
    sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date('2026-05-01T00:00:00Z'), regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })
  plain = 'AG-PLAIN'
  const plainId = await mkProject(plain)
  withAgents = 'AG-WITH'
  withAgentsId = await mkProject(withAgents)
  await spend(plainId, '2026-08-03T10:00:00Z', '80.000000', 'development')
  await spend(withAgentsId, '2026-08-03T10:00:00Z', '100.000000', 'development')
  await spend(withAgentsId, '2026-08-04T10:00:00Z', '50.000000', 'Support and operations')
  await spend(withAgentsId, '2026-08-05T10:00:00Z', '25.000000', null)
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
})

afterEach(() => {
  delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
})

describe('project outlook with agent run cost', () => {
  it('off: no agent query runs, the agent route is 404, and the response has no agent fields', async () => {
    await link(FOUNDRY, withAgentsId)
    await day(FOUNDRY, '2026-08-05', 40)
    const capture = createCapturingDb(t.url)
    hoisted.db = capture.db
    let o: ProjectOutlookResponse
    try {
      capture.drain()
      o = await outlook(DEV, withAgents)
    } finally {
      hoisted.db = undefined
    }
    const statements = capture.drain()
    await capture.end()
    expect(JSON.stringify(statements)).not.toMatch(/agent_project_link|agent_cost_day|activity_type/)
    expect(o.used_usd).toBe('175.00')
    expect(o.parts).toBeUndefined()
    expect(o.agents_linked).toBeUndefined()
    expect(o.incomplete_reasons).toBeUndefined()
    expect(o.dollars_incomplete).toBeUndefined()
    expect(await statusOf(agents(DEV, withAgents))).toBe(404)
  })

  it('on: parts add up to the total, the agent run cost is in the total and the forecast, and nothing is incomplete', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(FOUNDRY, withAgentsId)
    await day(FOUNDRY, '2026-08-05', 40)
    await status('2026-08-10')
    const o = await outlook(DEV, withAgents)
    expect(o.used_usd).toBe('215.00')
    expect(Object.fromEntries(o.parts!.map((p) => [p.part, p.cost_usd]))).toEqual({ build: '100.00', support: '50.00', run: '40.00', 'not-given': '25.00' })
    expect(o.parts!.reduce((n, p) => n + Number(p.cost_usd), 0)).toBe(Number(o.used_usd))
    expect(o.forecast_end_usd).not.toBeNull()
    expect(o.dollars_incomplete).toBeUndefined()
    expect((await outlook(DEV, plain)).parts).toBeUndefined()
  })

  it('on: a linked manual agent makes the total incomplete and states no budget status', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL}::uuid, 'copilot-studio', 'Onboarding helper', ${regionId}::uuid)`
    await link(MANUAL, withAgentsId)
    await status('2026-08-10')
    const o = await outlook(DEV, withAgents)
    expect(o.used_pct).toBeNull()
    expect(o.forecast_end_usd).toBeNull()
    expect(o.sentence).toContain('incomplete')
    expect(o.incomplete_reasons?.[0]).toBe('Onboarding helper: no per-agent figure. Microsoft does not report run cost per agent for Copilot Studio agents.')
    const a = await agents(DEV, withAgents)
    expect(a.complete).toBe(false)
    expect(a.this_month.agents[0]).toMatchObject({ run_usd: null, no_per_agent_figure: true })
  })

  it('on: an undelivered day makes it incomplete, and it clears once the export has delivered', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(FOUNDRY, withAgentsId)
    await day(FOUNDRY, '2026-08-05', 40)
    await status('2026-08-06')
    const late = await outlook(DEV, withAgents)
    expect(late.incomplete_reasons).toEqual(['agent run cost not delivered yet for 7–8 Aug'])
    expect(late.used_pct).toBeNull()
    await status('2026-08-08')
    const ok = await outlook(DEV, withAgents)
    expect(ok.incomplete_reasons).toBeUndefined()
    expect(ok.used_pct).toBe(22)
  })

  it('on: the two newest settled days still filling are drawn partial and do not make it incomplete', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(FOUNDRY, withAgentsId)
    await day(FOUNDRY, '2026-08-05', 40)
    await status('2026-08-08')
    const o = await outlook(DEV, withAgents)
    expect(o.dollars_incomplete).toBeUndefined()
    expect(o.agent_still_filling).toEqual(['2026-08-09', '2026-08-10'])
    expect(o.chart.actual.filter((p) => p.partial).map((p) => p.x)).toEqual([9, 10, 11])
    const a = await agents(DEV, withAgents)
    expect(a.complete).toBe(true)
    expect(a.still_filling_days).toEqual(['2026-08-09', '2026-08-10'])
  })

  it('on: the agent section answers a member, stays within the statement ceiling, and says nothing to a non-member', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await link(FOUNDRY, withAgentsId)
    await day(FOUNDRY, '2026-08-05', 40)
    await status('2026-08-10')
    const capture = createCapturingDb(t.url)
    hoisted.db = capture.db
    let a: ProjectAgentsResponse
    try {
      capture.drain()
      a = await agents(DEV, withAgents)
    } finally {
      hoisted.db = undefined
    }
    const statements = capture.drain()
    await capture.end()
    expect(statements.length).toBeLessThanOrEqual(12)
    expect(a.headline).toContain('$40 of that is its agents')
    expect(a.months.at(-1)).toMatchObject({ month: '2026-08', partial_reason: 'filling', run_usd: '40.00' })
    expect(a.notes).toHaveLength(2)
    expect(await statusOf(agents(OUTSIDER, withAgents))).toBe(404)
    expect(await statusOf(outlook(OUTSIDER, withAgents))).toBe(404)
    expect(await statusOf(agents(DEV, plain))).toBe(404)
  })
  it('on: a link that starts before the project was created keeps its earlier agent days in the frame; off, the frame is unchanged', async () => {
    const id = await mkProject('AG-EARLY')
    await t.client`UPDATE project SET created_at = '2026-08-10T08:00:00Z', end_date = '2026-08-31T00:00:00Z' WHERE id = ${id}::uuid`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${FOUNDRY}::uuid, ${id}::uuid, '2026-08-03')`
    for (const d of ['2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07', '2026-08-08', '2026-08-09']) await day(FOUNDRY, d, 10)
    await status('2026-08-10')
    expect((await outlook(DEV, 'AG-EARLY')).frame.from).toBe('2026-08-10')
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    const o = await outlook(DEV, 'AG-EARLY')
    expect(o.frame.kind).toBe('project')
    expect(o.frame.from).toBe('2026-08-03')
    expect(o.used_usd).toBe('70.00')
  })
})
