import { describe, it, expect } from 'vitest'
import { recordWorkerRunOutcome } from '../../../server/workers/run-health'
import { loadStates } from '../../../server/workers/ops-alert'

const RUN_ID = '9a1e0000-0000-4000-8000-000000000001'
const VALID_STATE = JSON.stringify({
  severity: 'critical',
  activeRuns: 1,
  delivered: true,
  lastSentAtMs: null,
  clearRuns: 0,
})

describe('recordWorkerRunOutcome', () => {
  it('resolves when the bookkeeping write throws, so the worker is not broken', async () => {
    const db = {
      update: () => {
        throw new Error('connection terminated')
      },
    }
    await expect(
      recordWorkerRunOutcome(db as never, RUN_ID, { status: 'success', durationMs: 5 }),
    ).resolves.toBeUndefined()
  })
})

describe('loadStates', () => {
  it('still returns the valid states when deleting an invalid row fails', async () => {
    let calls = 0
    const db = {
      execute: async () => {
        calls += 1
        if (calls === 1) {
          return [
            { key: 'not-a-condition', value: '{}' },
            { key: 'worker:alpha', value: VALID_STATE },
          ]
        }
        throw new Error('delete failed')
      },
    }
    const states = await loadStates(db as never, (key) => key === 'worker:alpha')
    expect([...states.keys()]).toEqual(['worker:alpha'])
    expect(calls).toBe(2)
  })
})
