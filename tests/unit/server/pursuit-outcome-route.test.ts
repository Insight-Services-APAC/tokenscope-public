// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const PROJECT = '9a1e0000-0000-4000-8000-0000000000a1'
const REGION = '9a1e0000-0000-4000-8000-0000000000b1'

const state = vi.hoisted(() => ({
  type: 'pursuit',
  before: null as string | null,
  body: {} as unknown,
  denied: false,
  statements: [] as unknown[],
  audits: [] as { payload: Record<string, unknown> }[],
}))

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, cb: (tx: unknown) => unknown) =>
    cb({
      execute: async (q: unknown) => {
        state.statements.push(q)
        const text = JSON.stringify(q)
        if (text.includes('UPDATE project')) return [{ id: PROJECT, code: 'P-1', pursuit_outcome: (state.body as { pursuit_outcome: string | null }).pursuit_outcome }]
        return [{ type: state.type, pursuit_outcome: state.before }]
      },
    }),
  ),
}))
vi.mock('../../../server/auth/project-authority', () => ({
  loadProjectTarget: vi.fn(async () => ({ id: PROJECT, regionId: REGION, couPath: 'x' })),
  assertProjectManagerOrAdmin: vi.fn(async () => {
    if (state.denied) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    return 'project-manager'
  }),
}))
vi.mock('../../../server/projects/last-manager', () => ({ lockProjectRowAt: vi.fn(async () => '2026-12-03T10:00:00.000Z') }))
vi.mock('../../../server/db/audit', () => ({
  recordAuditEvent: vi.fn(async (_tx: unknown, e: { payload: Record<string, unknown> }) => {
    state.audits.push(e)
  }),
}))
vi.mock('../../../server/auth/csrf', () => ({ assertSameOrigin: vi.fn() }))
vi.mock('../../../server/utils/validated-body', async (orig) => {
  const actual = await orig<typeof import('../../../server/utils/validated-body')>()
  return {
    ...actual,
    readValidated: vi.fn(async (_e: unknown, schema: { parse: (v: unknown) => unknown }) => {
      try {
        return schema.parse(state.body)
      } catch {
        throw Object.assign(new Error('invalid'), { statusCode: 400 })
      }
    }),
  }
})

const { default: handler } = await import('../../../server/api/v1/projects/[id]/pursuit-outcome.patch')

const MANAGER: Session = {
  teammateId: '9a1e0000-0000-4000-8000-0000000000c1',
  email: 'pm@x.test',
  displayName: 'PM',
  role: 'developer',
  regionId: REGION,
  orgPath: 'x',
}

function ev() {
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'PATCH',
    path: '/x',
    context: { params: { id: PROJECT } },
    node: {
      req: { method: 'PATCH', url: '/x', socket: { remoteAddress: '127.0.0.1' }, headers },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, headersSent: false },
    },
  }
  injectTestSession(e as never, MANAGER)
  return e as never
}
const call = () => (handler as (e: never) => Promise<{ pursuit_outcome: string | null }>)(ev())

beforeEach(() => {
  state.type = 'pursuit'
  state.before = null
  state.denied = false
  state.statements = []
  state.audits = []
})

describe('PATCH /projects/:id/pursuit-outcome', () => {
  it('lets a manager set the outcome of a pursuit and audits what changed', async () => {
    state.body = { pursuit_outcome: 'won' }
    const res = await call()
    expect(res.pursuit_outcome).toBe('won')
    expect(state.audits).toHaveLength(1)
    expect(state.audits[0]!.payload).toMatchObject({
      changed: { pursuit_outcome: 'won' },
      before: { pursuit_outcome: null },
      context: { via: 'project-manager', surface: 'project-pursuit-outcome' },
    })
  })

  it('lets a manager change it later, and clear it', async () => {
    state.before = 'won'
    state.body = { pursuit_outcome: 'lost' }
    expect((await call()).pursuit_outcome).toBe('lost')
    expect(state.audits[0]!.payload).toMatchObject({ before: { pursuit_outcome: 'won' } })
    state.body = { pursuit_outcome: null }
    expect((await call()).pursuit_outcome).toBeNull()
  })

  it('refuses an outcome on a project that is not a pursuit, and writes nothing', async () => {
    state.type = 'billable'
    state.body = { pursuit_outcome: 'won' }
    await expect(call()).rejects.toMatchObject({ statusCode: 400 })
    expect(JSON.stringify(state.statements)).not.toContain('UPDATE project')
    expect(state.audits).toHaveLength(0)
  })

  it('lets a manager clear an outcome that a project kept after it stopped being a pursuit', async () => {
    state.type = 'billable'
    state.before = 'won'
    state.body = { pursuit_outcome: null }
    expect((await call()).pursuit_outcome).toBeNull()
    expect(state.audits[0]!.payload).toMatchObject({ before: { pursuit_outcome: 'won' } })
  })

  it('refuses someone who is neither a manager of the project nor an admin', async () => {
    state.denied = true
    state.body = { pursuit_outcome: 'won' }
    await expect(call()).rejects.toMatchObject({ statusCode: 403 })
    expect(JSON.stringify(state.statements)).not.toContain('UPDATE project')
    expect(state.audits).toHaveLength(0)
  })

  it('refuses a value that is not one of the four outcomes', async () => {
    state.body = { pursuit_outcome: 'open' }
    await expect(call()).rejects.toMatchObject({ statusCode: 400 })
  })
})
