// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { consola } from 'consola'

const TEAMMATE = '9a1e0000-0000-4000-8000-0000000000c1'

const session = {
  teammateId: TEAMMATE,
  email: 'dev@n.test',
  displayName: 'Dev',
  role: 'developer',
  regionId: '9a1e0000-0000-4000-8000-0000000000c2',
  orgPath: 'n',
  issuedAt: new Date().toISOString(),
}

vi.mock('../../../server/utils/auth', () => ({
  tryAuth: vi.fn(async () => session),
}))

const withRequestRls = vi.fn()
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: (...args: unknown[]) => withRequestRls(...args),
}))

const handler = (await import('../../../server/api/v1/auth/me.get')).default

const call = async () =>
  (await handler({ context: {} } as never)) as unknown as {
    authenticated: boolean
    reporting?: { visible: boolean; scope: string | null }
    finops?: boolean
  }

beforeEach(() => {
  withRequestRls.mockReset()
  vi.spyOn(consola, 'error').mockImplementation(() => {})
})

describe('GET /auth/me under a failing database', () => {
  it('still answers 200, with the verdict failed CLOSED', async () => {
    withRequestRls.mockRejectedValue(new Error('connection refused'))

    const r = await call()

    expect(r.authenticated).toBe(true)
    expect(r.reporting).toEqual({ visible: false, scope: null })
    expect(r.finops).toBe(false)
    expect(r).toMatchObject({ email: 'dev@n.test', role: 'developer' })
  })

  it('a thrown transaction does not become a 500', async () => {
    withRequestRls.mockImplementation(() => {
      throw new Error('pool exhausted')
    })
    await expect(call()).resolves.toMatchObject({ authenticated: true })
  })

  it('serves the real verdict when the database is healthy', async () => {
    withRequestRls.mockResolvedValue({ reporting: { visible: true, scope: 'cost-centre' }, finops: true })
    const r = await call()
    expect(r.reporting).toEqual({ visible: true, scope: 'cost-centre' })
    expect(r.finops).toBe(true)
  })
})
