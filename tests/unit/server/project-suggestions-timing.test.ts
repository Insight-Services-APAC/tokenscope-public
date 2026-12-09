import { describe, it, expect, vi } from 'vitest'
import { createRequestTimingStore, requestTimingStorage } from '../../../server/observability/request-timing'

vi.mock('../../../server/usage/rollup-gate', () => ({
  resolveRollupCoverage: vi.fn(async () => ({})),
  resolveRollupGates: vi.fn(async () => [null]),
}))

const { suggestProjects } = await import('../../../server/usage/project-suggestions')

describe('suggestions read: each part rides Server-Timing as a phase', () => {
  it('times the gate, the device read and the provider-day read', async () => {
    const tx = { execute: vi.fn(async () => []) }
    const store = createRequestTimingStore()
    const out = await requestTimingStorage.run(store, () =>
      suggestProjects(tx as never, '9a1e0000-0000-4000-8000-000000000001', '2026-12-05T06:00:00.000Z'),
    )
    expect(out).toEqual({ devices: [], tool_days: [] })
    expect(tx.execute).toHaveBeenCalledTimes(2)
    expect((store.phases ?? []).map((p) => p.name).sort()).toEqual(['sg-days', 'sg-devices', 'sg-gate'])
  })
})
