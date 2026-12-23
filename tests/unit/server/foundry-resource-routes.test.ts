// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'

const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const AGENT = '9a1e0000-0000-4000-8000-0000000000a1'
const PROJECT = { id: '9a1e0000-0000-4000-8000-000000000101', code: 'ATLAS', display_name: 'Atlas', region_id: REGION }
const SUB = '9a1e0000-0000-4000-8000-000000000001'
const FULL = `/subscriptions/${SUB}/resourcegroups/rg-claims/providers/microsoft.cognitiveservices/accounts/foundry-claims-prod`

const state = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[][] }))

vi.mock('../../../server/agent-cost/config', async (importOriginal) => ({ ...(await importOriginal<object>()), agentCostOn: () => true }))
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, cb: (tx: unknown) => unknown) => cb({ execute: async () => state.rows.shift() ?? [] })),
}))
vi.mock('../../../server/db/batched-reads', () => ({ batchedReads: (tx: unknown) => tx }))
vi.mock('../../../server/usage/consumption', () => ({
  requireProjectMembership: vi.fn(async () => PROJECT),
  findProjectForAdmin: vi.fn(async () => null),
}))
vi.mock('../../../server/auth/report-scope', () => ({ resolveReportGrants: vi.fn(async () => ({})) }))
vi.mock('../../../server/reporting/project-depth', () => ({
  resolveProjectReportsAdmission: vi.fn(async () => ({
    project: { id: PROJECT.id, code: PROJECT.code, displayName: PROJECT.display_name, regionId: REGION },
  })),
}))
vi.mock('../../../server/agent-cost/project-agent-cost', () => ({
  fetchProjectAgentCost: vi.fn(async () => ({
    agents: [{ id: AGENT, kind: 'foundry', name: 'Claims Triage Agent', foundryResource: FULL }],
    days: [],
    incomplete: [],
    deliveredThrough: null,
    firstTaggedDay: null,
    stillFillingDays: [],
  })),
}))
vi.mock('../../../server/usage/project-agent-reads', () => ({
  completeProjectSpendByMonthActivity: vi.fn(async () => ({ rows: [], unpricedMonths: [], lowerBoundMonths: [] })),
  fetchProjectOlderMonthActivity: vi.fn(async () => ({ rows: [], unpricedMonths: [], lowerBoundMonths: [] })),
  fetchProjectMonthlyBudgets: vi.fn(async () => new Map()),
}))
vi.mock('../../../server/usage/rollup-gate', () => ({ resolveProjectOwnGate: vi.fn(async () => ({})) }))
vi.mock('../../../server/agent-cost/part-mapping', () => ({ loadPartMapping: vi.fn(async () => []) }))

const { default: memberRoute } = await import('../../../server/api/v1/me/projects/[code]/agents.get')
const { default: reportsRoute } = await import('../../../server/api/v1/reports/project/[code]/agents.get')
const { default: adminAgentsRoute } = await import('../../../server/api/v1/admin/agents/index.get')
const { default: auditRoute } = await import('../../../server/api/v1/admin/audit/index.get')

function ev(role: string) {
  const session = { teammateId: AGENT, email: 'a@x.test', displayName: 'A', role, regionId: REGION, orgPath: 'x' } as unknown as Session
  const e = {
    method: 'GET',
    path: '/x',
    context: { params: { code: 'ATLAS' }, serverClock: resolveServerClock(new Date('2026-12-03T10:00:00Z')) },
    node: {
      req: { method: 'GET', url: '/x', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450' } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, headersSent: false },
    },
  }
  injectTestSession(e as never, session)
  return e as never
}

const call = <T>(route: unknown, role: string) => (route as (e: never) => Promise<T>)(ev(role))

type Section = { this_month: { agents: { foundry_resource: string; foundry_resource_id?: string }[] } }

beforeEach(() => {
  state.rows = []
})

describe.each([
  ['member route', memberRoute, 'developer'],
  ['reports route', reportsRoute, 'manager'],
])('%s and the Foundry resource id', (_name, route, role) => {
  it('sends a non-admin the resource name and no subscription or resource group', async () => {
    const out = await call<Section>(route, role)
    expect(out.this_month.agents[0]!.foundry_resource).toBe('foundry-claims-prod')
    expect(out.this_month.agents[0]).not.toHaveProperty('foundry_resource_id')
    expect(JSON.stringify(out)).not.toMatch(/subscriptions|resourcegroups|rg-claims/)
    expect(JSON.stringify(out)).not.toContain(SUB)
  })

  it('sends an admin the name and the full id', async () => {
    const out = await call<Section>(route, 'platform-admin')
    expect(out.this_month.agents[0]).toMatchObject({ foundry_resource: 'foundry-claims-prod', foundry_resource_id: FULL })
  })
})

describe('admin screens and the Foundry resource id', () => {
  const agentRow = { id: AGENT, kind: 'foundry', name: 'triage', foundry_resource: FULL, cost: null, history: [], total: '1' }
  const auditRow = { id: AGENT, event_type: 'agent-linked', automatic: false, payload: { name: 'triage', foundryResource: FULL } }

  it.each([
    ['admin', 'foundry-claims-prod'],
    ['platform-admin', FULL],
  ])('the agents list gives role %s %s', async (role, shown) => {
    state.rows = [[agentRow], []]
    const out = await call<{ agents: { foundryResource: string }[] }>(adminAgentsRoute, role)
    expect(out.agents[0]!.foundryResource).toBe(shown)
  })

  it.each([
    ['admin', 'foundry-claims-prod'],
    ['platform-admin', FULL],
  ])('the audit log gives role %s %s', async (role, shown) => {
    state.rows = [[auditRow], [{ total: '1' }]]
    const out = await call<{ events: { payload: { foundryResource: string } }[] }>(auditRoute, role)
    expect(out.events[0]!.payload.foundryResource).toBe(shown)
  })
})
