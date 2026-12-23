// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const TX = { tx: true }
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: async (_e: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(TX),
}))
const accept = vi.fn()
const dismiss = vi.fn()
vi.mock('../../../server/rate-refresh/cards', () => ({
  acceptHeldPrice: (...a: unknown[]) => accept(...a),
  dismissHeldPrice: (...a: unknown[]) => dismiss(...a),
}))

const { default: heldPost } = await import('../../../server/api/v1/admin/rate-cards/held/[id].post')

const HELD = '9a1e0000-0000-4000-8000-0000000000e1'
const NEW_CARD = '9a1e0000-0000-4000-8000-0000000000d3'
const ADMIN = '9a1e0000-0000-4000-8000-0000000000a1'
const CLOCK = { now: '2026-12-22T10:00:00.000Z', today: '2026-12-22', settledThrough: '2026-12-21' }

function call(role: string, body: unknown, { id = HELD, origin = 'http://localhost:3450' } = {}) {
  const url = `/api/v1/admin/rate-cards/held/${id}`
  const headers = { host: 'localhost:3450', origin, 'content-type': 'application/json', 'user-agent': 'unit' }
  const e = {
    method: 'POST',
    path: url,
    headers: new Headers(headers),
    context: { params: { id }, serverClock: CLOCK },
    node: {
      req: { method: 'POST', url, socket: { remoteAddress: '127.0.0.1' }, headers, body },
      res: { statusCode: 200, getHeader: () => undefined, setHeader: () => {}, removeHeader: () => {}, headersSent: false },
    },
  }
  const session = {
    teammateId: ADMIN,
    email: 'held@x.test',
    displayName: 'Held',
    role,
    regionId: '9a1e0000-0000-4000-8000-0000000000b1',
    orgPath: 'x',
  } as Session
  injectTestSession(e as never, session)
  return heldPost(e as never)
}

describe('POST /api/v1/admin/rate-cards/held/:id', () => {
  beforeEach(() => {
    vi.stubEnv('NUXT_RATE_REFRESH_ENABLED', '')
    accept.mockReset().mockResolvedValue({ cardId: NEW_CARD })
    dismiss.mockReset().mockResolvedValue(true)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('accepts as the signed-in Admin and answers the new card version', async () => {
    expect(await call('platform-admin', { action: 'accept' })).toEqual({ rate_card_id: NEW_CARD })
    expect(accept).toHaveBeenCalledWith(TX, HELD, expect.objectContaining({ teammateId: ADMIN, userAgent: 'unit' }), CLOCK)
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('dismisses without a new card version', async () => {
    expect(await call('platform-admin', { action: 'dismiss' })).toEqual({ rate_card_id: null })
    expect(accept).not.toHaveBeenCalled()
  })

  it('answers 409 when the change is no longer the one waiting', async () => {
    accept.mockResolvedValue(null)
    dismiss.mockResolvedValue(false)
    await expect(call('platform-admin', { action: 'accept' })).rejects.toMatchObject({ statusCode: 409 })
    await expect(call('platform-admin', { action: 'dismiss' })).rejects.toMatchObject({ statusCode: 409 })
  })

  it('decides nothing while the refresh is off', async () => {
    vi.stubEnv('NUXT_RATE_REFRESH_ENABLED', 'false')
    await expect(call('platform-admin', { action: 'accept' })).rejects.toMatchObject({ statusCode: 409 })
    expect(accept).not.toHaveBeenCalled()
  })

  it('refuses every role but Admin, region admins included', async () => {
    for (const role of ['admin', 'finops', 'manager', 'developer']) {
      await expect(call(role, { action: 'accept' })).rejects.toMatchObject({ statusCode: 403 })
    }
    expect(accept).not.toHaveBeenCalled()
  })

  it('refuses another origin, a malformed id and an unknown action', async () => {
    await expect(call('platform-admin', { action: 'accept' }, { origin: 'https://other.example' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(call('platform-admin', { action: 'accept' }, { id: 'nope' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(call('platform-admin', { action: 'approve' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(call('platform-admin', {})).rejects.toMatchObject({ statusCode: 400 })
    expect(accept).not.toHaveBeenCalled()
    expect(dismiss).not.toHaveBeenCalled()
  })
})
