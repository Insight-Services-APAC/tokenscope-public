// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'

const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const OTHER_REGION = '9a1e0000-0000-4000-8000-0000000000b2'
const PROJECT = '9a1e0000-0000-4000-8000-000000000101'
const TX = { tx: true }

const state = vi.hoisted(() => ({
  membership: null as null | { id: string; code: string; region_id: string; access: string },
  adminFind: null as null | { id: string; code: string; region_id: string; access: string },
  isManager: false,
  budgetEnd: null as unknown,
  gettingStarted: null as unknown,
  ack: { acknowledged: true },
  calls: { budgetEnd: 0, gettingStarted: 0, ack: 0 },
  ackArgs: null as unknown,
}))

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, cb: (tx: unknown) => unknown) => cb(TX)),
}))
vi.mock('../../../server/usage/consumption', () => ({
  requireProjectMembership: vi.fn(async () => state.membership),
  findProjectForAdmin: vi.fn(async () => state.adminFind),
}))
vi.mock('../../../server/projects/outlook-load', () => ({
  memberCanDecide: vi.fn((_id: string, isAdmin: boolean) => async () => isAdmin || state.isManager),
}))
vi.mock('../../../server/projects/budget-end', () => ({
  loadBudgetEndAlert: vi.fn(async () => {
    state.calls.budgetEnd += 1
    return state.budgetEnd
  }),
  acknowledgeBudgetEnd: vi.fn(async (_tx: unknown, args: unknown) => {
    state.calls.ack += 1
    state.ackArgs = args
    return state.ack
  }),
}))
vi.mock('../../../server/projects/getting-started-load', () => ({
  loadGettingStarted: vi.fn(async () => {
    state.calls.gettingStarted += 1
    return state.gettingStarted
  }),
}))
vi.mock('../../../server/auth/project-authority', async (orig) => ({
  ...(await orig<typeof import('../../../server/auth/project-authority')>()),
  loadProjectTarget: vi.fn(async () => ({ id: PROJECT, regionId: REGION, couPath: 'x' })),
}))
vi.mock('../../../server/auth/org-roles', () => ({ isProjectManager: vi.fn(async () => state.isManager) }))
vi.mock('../../../server/projects/last-manager', () => ({ lockProjectRowAt: vi.fn(async (_tx: unknown, _id: string, at: string) => at) }))

const { default: setupGet } = await import('../../../server/api/v1/me/projects/[code]/setup.get')
const { default: ackPost } = await import('../../../server/api/v1/projects/[id]/budget-end-ack.post')

const session = (over: Partial<Session> = {}): Session => ({
  teammateId: '9a1e0000-0000-4000-8000-0000000000a1',
  email: 'pm@x.test',
  displayName: 'PM',
  role: 'developer',
  regionId: REGION,
  orgPath: 'x',
  ...over,
})

type Handler = (e: never) => Promise<unknown>

function ev(as: Session, opts: { method: string; params: Record<string, string>; body?: unknown; origin?: string }) {
  const headers: Record<string, string> = {
    host: 'localhost:3450',
    origin: opts.origin ?? 'http://localhost:3450',
    'content-type': 'application/json',
  }
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: opts.params, serverClock: resolveServerClock(new Date('2026-12-17T10:00:00Z')) },
    node: {
      req: { method: opts.method, url: '/x', body: opts.body, socket: { remoteAddress: '127.0.0.1' }, headers },
      res: {
        _h: {} as Record<string, string>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        headersSent: false,
      },
    },
  }
  injectTestSession(e as never, as)
  return e as never
}

async function statusOf(h: Handler, e: never): Promise<number | string> {
  try {
    await h(e)
    return 200
  } catch (err) {
    return (err as { statusCode?: number }).statusCode ?? (err as Error).message
  }
}

beforeEach(() => {
  state.membership = { id: PROJECT, code: 'HARBOUR', region_id: REGION, access: 'member' }
  state.adminFind = null
  state.isManager = true
  state.budgetEnd = { last_budget_day: '2026-12-31', project_last_day: '2027-03-31', days_left: 14, renewal: { monthly_usd: '2000.00', total_usd: '6000.00', months: 3, from: '2027-01-01T00:00:00.000000Z', until: '2027-03-31T12:00:00.000000Z', first_day: '2027-01-01', last_day: '2027-03-31', recent: { months: 3, average_usd: '1870.00' } } }
  state.gettingStarted = { day: 3, days: 14, checks: [] }
  state.ack = { acknowledged: true }
  state.calls = { budgetEnd: 0, gettingStarted: 0, ack: 0 }
  state.ackArgs = null
})

describe('GET /api/v1/me/projects/:code/setup', () => {
  const get = (as: Session) => ev(as, { method: 'GET', params: { code: 'HARBOUR' } })

  it('gives a manager the alert, the strip and the server clock (today and the last settled day)', async () => {
    const out = (await (setupGet as Handler)(get(session()))) as Record<string, unknown>
    expect(out).toEqual({ today: '2026-12-17', settled_through: '2026-12-16', budget_end: state.budgetEnd, getting_started: state.gettingStarted })
  })

  it('refuses a contributor with 403 and reads nothing for them', async () => {
    state.isManager = false
    expect(await statusOf(setupGet as Handler, get(session()))).toBe(403)
    expect(state.calls.budgetEnd + state.calls.gettingStarted).toBe(0)
  })

  it('a stranger to the project gets the same 404 as the rest of the page', async () => {
    state.membership = null
    expect(await statusOf(setupGet as Handler, get(session()))).toBe(404)
    expect(state.calls.budgetEnd + state.calls.gettingStarted).toBe(0)
  })

  it('an admin of the project region may read it without being a member, an admin of another region may not', async () => {
    state.membership = null
    state.isManager = false
    state.adminFind = { id: PROJECT, code: 'HARBOUR', region_id: REGION, access: 'admin' }
    expect(await statusOf(setupGet as Handler, get(session({ role: 'admin', regionId: REGION })))).toBe(200)
    expect(await statusOf(setupGet as Handler, get(session({ role: 'admin', regionId: OTHER_REGION })))).toBe(404)
  })
})

describe('POST /api/v1/projects/:id/budget-end-ack', () => {
  const post = (as: Session, body: unknown, origin?: string) => ev(as, { method: 'POST', params: { id: PROJECT }, body, origin })

  it('records the answer for the budget end the manager was shown', async () => {
    const out = await (ackPost as Handler)(post(session(), { budget_end_day: '2026-12-31' }))
    expect(out).toEqual({ acknowledged: true })
    expect(state.ackArgs).toMatchObject({ projectId: PROJECT, budgetEndDay: '2026-12-31', actorTeammateId: session().teammateId })
  })

  it('refuses a contributor with 403 and writes nothing', async () => {
    state.isManager = false
    expect(await statusOf(ackPost as Handler, post(session(), { budget_end_day: '2026-12-31' }))).toBe(403)
    expect(state.calls.ack).toBe(0)
  })

  it('an admin of the region may answer, an admin of another region may not', async () => {
    state.isManager = false
    expect(await statusOf(ackPost as Handler, post(session({ role: 'admin', regionId: REGION }), { budget_end_day: '2026-12-31' }))).toBe(200)
    expect(await statusOf(ackPost as Handler, post(session({ role: 'admin', regionId: OTHER_REGION }), { budget_end_day: '2026-12-31' }))).toBe(403)
  })

  it('refuses a cross-origin request and an impossible day', async () => {
    expect(await statusOf(ackPost as Handler, post(session(), { budget_end_day: '2026-12-31' }, 'http://evil.test'))).toBe(403)
    expect(await statusOf(ackPost as Handler, post(session(), { budget_end_day: '2026-02-31' }))).toBe(400)
    expect(await statusOf(ackPost as Handler, post(session(), {}))).toBe(400)
    expect(state.calls.ack).toBe(0)
  })
})
