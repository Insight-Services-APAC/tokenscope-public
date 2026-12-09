// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

const TEAMMATE = '9a1e0000-0000-4000-8000-0000000000d1'

vi.mock('../../../server/auth/rbac', () => ({
  requireAuth: vi.fn(async () => ({ teammateId: TEAMMATE })),
}))
vi.mock('../../../server/utils/request-clock', () => ({
  requestClock: () => ({ now: Date.parse('2026-12-05T06:17:00.000Z') }),
}))
const suggestProjects = vi.fn(async () => ({ devices: [], tool_days: [] }))
vi.mock('../../../server/usage/project-suggestions', () => ({
  suggestProjects: (...args: unknown[]) => suggestProjects(...(args as [])),
}))
const withRequestRls = vi.fn(async (_event: unknown, fn: (tx: unknown) => Promise<unknown>, _opts?: unknown) => fn({}))
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: (...args: unknown[]) => withRequestRls(...(args as [unknown, (tx: unknown) => Promise<unknown>, unknown])),
}))

const handler = (await import('../../../server/api/v1/me/sessions/suggestions.get')).default

describe('GET /me/sessions/suggestions', () => {
  it('reads the rollup gate and the rollup in one repeatable-read snapshot', async () => {
    const out = await handler({ context: {} } as never)
    expect(out).toEqual({ devices: [], tool_days: [] })
    expect(withRequestRls).toHaveBeenCalledTimes(1)
    expect(withRequestRls.mock.calls[0]![2]).toEqual({ isolationLevel: 'repeatable read' })
    expect(suggestProjects).toHaveBeenCalledWith({}, TEAMMATE, '2026-12-05T06:17:00.000Z')
  })
})
