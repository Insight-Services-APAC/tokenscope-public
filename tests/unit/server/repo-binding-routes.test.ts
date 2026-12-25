// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createError } from 'h3'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'

const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const OTHER_REGION = '9a1e0000-0000-4000-8000-0000000000b2'
const PROJECT = '9a1e0000-0000-4000-8000-000000000101'
const BINDING = '9a1e0000-0000-4000-8000-0000000000e1'
const TX = { tx: true }

const BOUND = { id: BINDING, repository: 'acme/web-app', host: 'github.com', bound_at: '2026-12-17T10:00:00.000000Z', bound_by_name: 'PM' }

const state = vi.hoisted(() => ({
  isManager: false,
  isMember: false,
  conflict: false,
  calls: { bind: 0, unbind: 0, list: 0 },
  bindArgs: null as unknown,
  unbindArgs: null as unknown,
}))

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, cb: (tx: unknown) => unknown) => cb(TX)),
}))
vi.mock('../../../server/auth/project-authority', async (orig) => ({
  ...(await orig<typeof import('../../../server/auth/project-authority')>()),
  loadProjectTarget: vi.fn(async () => ({ id: PROJECT, regionId: REGION, couPath: 'x' })),
}))
vi.mock('../../../server/auth/org-roles', () => ({ isProjectManager: vi.fn(async () => state.isManager) }))
vi.mock('../../../server/projects/last-manager', () => ({ lockProjectRowAt: vi.fn(async (_tx: unknown, _id: string, at: string) => at) }))
vi.mock('../../../server/projects/repo-binding', () => ({
  isProjectMember: vi.fn(async () => state.isMember),
  listRepoBindings: vi.fn(async () => {
    state.calls.list += 1
    return [BOUND]
  }),
  bindRepository: vi.fn(async (_tx: unknown, args: unknown) => {
    state.calls.bind += 1
    state.bindArgs = args
    if (state.conflict) {
      throw createError({ statusCode: 409, statusMessage: 'Repository already bound', data: { detail: 'acme/web-app is already bound to project OTHER-1.' } })
    }
    return { created: true, binding: BOUND }
  }),
  unbindRepository: vi.fn(async (_tx: unknown, args: unknown) => {
    state.calls.unbind += 1
    state.unbindArgs = args
    return BOUND
  }),
}))

const { default: listGet } = await import('../../../server/api/v1/projects/[id]/repositories/index.get')
const { default: bindPost } = await import('../../../server/api/v1/projects/[id]/repositories/index.post')
const { default: unbindDelete } = await import('../../../server/api/v1/projects/[id]/repositories/[bindingId].delete')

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
  const headers: Record<string, string> = { host: 'localhost:3450', origin: opts.origin ?? 'http://localhost:3450', 'content-type': 'application/json' }
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: opts.params, serverClock: resolveServerClock(new Date('2026-12-17T10:00:00Z')) },
    node: {
      req: { method: opts.method, url: '/x', body: opts.body, socket: { remoteAddress: '127.0.0.1' }, headers },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, headersSent: false },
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

const post = (as: Session, body: unknown, origin?: string) => ev(as, { method: 'POST', params: { id: PROJECT }, body, origin })
const del = (as: Session) => ev(as, { method: 'DELETE', params: { id: PROJECT, bindingId: BINDING } })
const list = (as: Session) => ev(as, { method: 'GET', params: { id: PROJECT } })

beforeEach(() => {
  state.isManager = true
  state.isMember = false
  state.conflict = false
  state.calls = { bind: 0, unbind: 0, list: 0 }
  state.bindArgs = null
  state.unbindArgs = null
})

describe('POST /api/v1/projects/:id/repositories', () => {
  it("lets the project's manager bind, as themselves and at the post-lock instant", async () => {
    const out = await (bindPost as Handler)(post(session(), { repository: 'acme/web-app' }))
    expect(out).toEqual({ created: true, binding: BOUND })
    expect(state.bindArgs).toMatchObject({ projectId: PROJECT, repository: 'acme/web-app', actor: { teammateId: session().teammateId } })
    expect((state.bindArgs as { at: string }).at).toBe('2026-12-17T10:00:00.000Z')
  })

  it('holds a plain member to their own reported repositories, not a manager', async () => {
    const post = () => (bindPost as Handler)(ev(session(), { method: 'POST', params: { id: PROJECT }, body: { repository: 'acme/web-app' } }))
    state.isManager = false
    state.isMember = true
    await post()
    expect(state.bindArgs).toMatchObject({ memberOnly: true })
    state.isManager = true
    await post()
    expect(state.bindArgs).toMatchObject({ memberOnly: false })
  })

  it('lets an admin of the project region and a member bind, and refuses someone not on the project and an admin of another region with 403', async () => {
    state.isManager = false
    expect(await statusOf(bindPost as Handler, post(session({ role: 'admin', regionId: REGION }), { repository: 'acme/web-app' }))).toBe(200)
    expect(state.calls.bind).toBe(1)
    expect(await statusOf(bindPost as Handler, post(session(), { repository: 'acme/web-app' }))).toBe(403)
    expect(await statusOf(bindPost as Handler, post(session({ role: 'admin', regionId: OTHER_REGION }), { repository: 'acme/web-app' }))).toBe(403)
    expect(state.calls.bind).toBe(1)
    state.isMember = true
    expect(await statusOf(bindPost as Handler, post(session(), { repository: 'acme/web-app' }))).toBe(200)
    expect(state.calls.bind).toBe(2)
  })

  it('passes the 409 that names the other project through, and refuses a foreign origin or an empty body', async () => {
    state.conflict = true
    expect(await statusOf(bindPost as Handler, post(session(), { repository: 'acme/web-app' }))).toBe(409)
    state.conflict = false
    state.calls.bind = 0
    expect(await statusOf(bindPost as Handler, post(session(), { repository: 'acme/web-app' }, 'http://evil.test'))).toBe(403)
    expect(await statusOf(bindPost as Handler, post(session(), {}))).toBe(400)
    expect(state.calls.bind).toBe(0)
  })
})

describe('DELETE /api/v1/projects/:id/repositories/:bindingId', () => {
  it("lets the project's manager or an admin of its region remove a binding, naming the binding and the project", async () => {
    expect(await statusOf(unbindDelete as Handler, del(session()))).toBe(200)
    expect(state.unbindArgs).toMatchObject({ projectId: PROJECT, bindingId: BINDING, actor: { teammateId: session().teammateId } })
    state.isManager = false
    expect(await statusOf(unbindDelete as Handler, del(session({ role: 'admin', regionId: REGION })))).toBe(200)
    expect(state.calls.unbind).toBe(2)
  })

  it('refuses a plain member and another region admin with 403 and removes nothing', async () => {
    state.isManager = false
    expect(await statusOf(unbindDelete as Handler, del(session()))).toBe(403)
    expect(await statusOf(unbindDelete as Handler, del(session({ role: 'admin', regionId: OTHER_REGION })))).toBe(403)
    expect(state.calls.unbind).toBe(0)
  })
})

describe('GET /api/v1/projects/:id/repositories', () => {
  it('lists for a manager or a region admin and refuses everyone else', async () => {
    expect(await (listGet as Handler)(list(session()))).toEqual({ repositories: [BOUND] })
    state.isManager = false
    expect(await statusOf(listGet as Handler, list(session({ role: 'admin', regionId: REGION })))).toBe(200)
    expect(await statusOf(listGet as Handler, list(session()))).toBe(403)
    expect(await statusOf(listGet as Handler, list(session({ role: 'admin', regionId: OTHER_REGION })))).toBe(403)
    expect(state.calls.list).toBe(2)
  })
})
