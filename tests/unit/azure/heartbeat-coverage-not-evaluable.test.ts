// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { runHeartbeatCoverage } from '../../../server/workers/heartbeat-coverage'

function makeFakeDb(notEvaluableCount: string) {
  const execute = vi.fn()
  execute.mockResolvedValueOnce([])
  execute.mockResolvedValueOnce([{ n: notEvaluableCount }])
  return { execute }
}

describe('runHeartbeatCoverage — notEvaluable (S10 B)', () => {
  it('reports the non-Claude population size independent of the (empty) Claude scan', async () => {
    const db = makeFakeDb('7')
    const result = await runHeartbeatCoverage(db as never, { now: new Date('2026-07-15T00:00:00Z') })
    expect(result.sessionsScanned).toBe(0)
    expect(result.quarantined).toBe(0)
    expect(result.resolved).toBe(0)
    expect(result.notEvaluable).toBe(7)
  })

  it('is zero when there is no non-Claude activity in the window', async () => {
    const db = makeFakeDb('0')
    const result = await runHeartbeatCoverage(db as never, { now: new Date('2026-07-15T00:00:00Z') })
    expect(result.notEvaluable).toBe(0)
  })
})
