import { describe, it, expect, vi } from 'vitest'
import { acquireWorkerDispatchLock } from '../../../server/workers/dispatch-lock'

const { reserved, reserve } = vi.hoisted(() => {
  const release = vi.fn()
  const reservedFn = Object.assign(vi.fn(), { release })
  return { reserved: reservedFn, reserve: vi.fn(async () => reservedFn) }
})

vi.mock('../../../drizzle/connect', () => ({
  clientUrl: () => 'postgres://x',
  createDbClient: () => ({ reserve, end: async () => undefined }),
  RUNTIME_SESSION_PARAMETERS: {},
}))

describe('releasing a dispatch lock whose connection is already gone', () => {
  it('resolves, and still hands the connection back', async () => {
    reserved.mockReset()
    reserved.release.mockReset()
    reserved.mockResolvedValueOnce([{ locked: true }])
    const lock = await acquireWorkerDispatchLock({ $client: {} } as never, 'session-gc')
    expect(lock.acquired).toBe(true)

    reserved.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
    await expect(lock.release()).resolves.toBeUndefined()
    expect(reserved.release).toHaveBeenCalledTimes(1)
  })
})
