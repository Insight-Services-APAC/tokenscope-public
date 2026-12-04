import { describe, it, expect, vi, beforeEach } from 'vitest'
import { withProviderSource } from '../../../server/workers/source-lock'

const { acquire, release } = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: vi.fn(async () => undefined),
}))
vi.mock('../../../server/workers/dispatch-lock', () => ({ acquireWorkerDispatchLock: acquire }))

beforeEach(() => {
  acquire.mockReset()
  release.mockClear()
})

describe('withProviderSource', () => {
  it('the only run of a source works alone, and gives the source back afterwards', async () => {
    acquire.mockResolvedValue({ acquired: true, release })
    const seen = await withProviderSource({}, 'anthropic-analytics-api:acme', async (run) => run)
    expect(seen).toEqual({ alone: true, contended: false })
    expect(acquire).toHaveBeenCalledExactlyOnceWith({}, 'provider-source:anthropic-analytics-api:acme')
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('a run that finds another in flight is NOT alone and IS contended: it rewrites what it asserts and does not prune', async () => {
    acquire.mockResolvedValue({ acquired: false, release })
    expect(await withProviderSource({}, 'copilot-seat:acme', async (run) => run)).toEqual({ alone: false, contended: true })
  })

  it('a database handle that cannot lock rewrites (the safe side) and still prunes: nothing shows another run', async () => {
    acquire.mockRejectedValue(new Error('dispatch-lock: db client has no registered URL'))
    expect(await withProviderSource({}, 'copilot-seat:acme', async (run) => run)).toEqual({ alone: false, contended: false })
  })

  it('any other failure to ask for the lock counts as contended: it proves nothing about another run', async () => {
    acquire.mockRejectedValue(new Error('connection terminated unexpectedly'))
    expect(await withProviderSource({}, 'copilot-seat:acme', async (run) => run)).toEqual({ alone: false, contended: true })
  })

  it('gives the source back when the work throws', async () => {
    acquire.mockResolvedValue({ acquired: true, release })
    await expect(
      withProviderSource({}, 'copilot-seat:acme', async () => {
        throw new Error('pull failed')
      }),
    ).rejects.toThrow('pull failed')
    expect(release).toHaveBeenCalledTimes(1)
  })
})
