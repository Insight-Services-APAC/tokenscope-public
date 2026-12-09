// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import { agentFocusMonth } from '../../../server/agent-cost/project-agents-section'

const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const PROJECT = { id: '9a1e0000-0000-4000-8000-000000000101', code: 'ATLAS', display_name: 'Atlas', region_id: REGION }

const state = vi.hoisted(() => ({
  member: true as boolean,
  admitted: true as boolean,
  loaded: [] as unknown[][],
}))

vi.mock('../../../server/agent-cost/config', async (importOriginal) => ({ ...(await importOriginal<object>()), agentCostOn: () => true }))
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, cb: (tx: unknown) => unknown) => cb({})),
}))
vi.mock('../../../server/db/batched-reads', () => ({ batchedReads: (tx: unknown) => tx }))
vi.mock('../../../server/usage/consumption', () => ({
  requireProjectMembership: vi.fn(async () => (state.member ? PROJECT : null)),
  findProjectForAdmin: vi.fn(async () => null),
}))
vi.mock('../../../server/auth/report-scope', () => ({ resolveReportGrants: vi.fn(async () => ({})) }))
vi.mock('../../../server/reporting/project-depth', () => ({
  resolveProjectReportsAdmission: vi.fn(async () => {
    if (!state.admitted) throw Object.assign(new Error('Not Found'), { statusCode: 404 })
    return { project: { id: PROJECT.id, code: PROJECT.code, displayName: PROJECT.display_name, regionId: REGION } }
  }),
}))
vi.mock('../../../server/agent-cost/project-agents-load', () => ({
  loadProjectAgents: vi.fn(async (...args: unknown[]) => {
    state.loaded.push(args)
    return { this_month: { label: 'x' } }
  }),
}))

const { default: memberRoute } = await import('../../../server/api/v1/me/projects/[code]/agents.get')
const { default: reportsRoute } = await import('../../../server/api/v1/reports/project/[code]/agents.get')

const DEV: Session = {
  teammateId: '9a1e0000-0000-4000-8000-0000000000a1',
  email: 'dev@x.test',
  displayName: 'Dev',
  role: 'developer',
  regionId: REGION,
  orgPath: 'x',
}

function ev(query: string) {
  const url = `/x${query}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code: 'ATLAS' }, serverClock: resolveServerClock(new Date('2026-12-03T10:00:00Z')) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450' } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, headersSent: false },
    },
  }
  injectTestSession(e as never, DEV)
  return e as never
}

const ROUTES = [
  ['member route', memberRoute],
  ['reports route', reportsRoute],
] as const

const statusOf = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? 500
  }
}

beforeEach(() => {
  state.member = true
  state.admitted = true
  state.loaded = []
})

describe.each(ROUTES)('agents %s with ?month=', (_name, route) => {
  const call = (q: string) => (route as (e: never) => Promise<unknown>)(ev(q))

  it('passes a valid past month to the load', async () => {
    await call('?month=2026-10')
    expect(state.loaded[0]![3]).toBe('2026-10')
  })

  it('passes none when no month is given', async () => {
    await call('')
    expect(state.loaded[0]![3] ?? null).toBeNull()
  })

  it('accepts a future month at the route and the load falls back to this month', async () => {
    await call('?month=2027-03')
    expect(state.loaded[0]![3]).toBe('2027-03')
    expect(agentFocusMonth('2027-03', '2026-12-03')).toBe('2026-12')
  })

  it('reads the oldest month of the twelve shown, and refuses an earlier one with 400', async () => {
    await call('?month=2026-01')
    expect(state.loaded[0]![3]).toBe('2026-01')
    for (const old of ['2025-12', '0001-01']) {
      expect(await statusOf(call(`?month=${old}`))).toBe(400)
    }
    expect(state.loaded).toHaveLength(1)
  })

  it('refuses a malformed month with 400 before reading anything', async () => {
    for (const bad of ['abc', '2026-13', '2026-1', '2026-10-01']) {
      expect(await statusOf(call(`?month=${bad}`))).toBe(400)
    }
    expect(state.loaded).toHaveLength(0)
  })
})

describe('agents routes keep refusing people who may not see the project', () => {
  it('answers a non-member of the member route with 404 and reads nothing', async () => {
    state.member = false
    expect(await statusOf((memberRoute as (e: never) => Promise<unknown>)(ev('?month=2026-10')))).toBe(404)
    expect(state.loaded).toHaveLength(0)
  })

  it('refuses a caller the reports route does not admit and reads nothing', async () => {
    state.admitted = false
    expect(await statusOf((reportsRoute as (e: never) => Promise<unknown>)(ev('?month=2026-10')))).toBe(404)
    expect(state.loaded).toHaveLength(0)
  })
})
