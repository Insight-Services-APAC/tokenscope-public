import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScheduledAggregateRollup } from '../../../server/workers/aggregate-rollup'

type Steps = NonNullable<Parameters<typeof runScheduledAggregateRollup>[1]>

const week = { from: '2026-11-01', before: '2026-11-08' }
const db = { execute: vi.fn(async () => []) } as unknown as Parameters<typeof runScheduledAggregateRollup>[0]
const totals = { rows: 1 }

function run(advance: () => Promise<unknown>, rollup: (opts?: { onlyDays?: unknown }) => Promise<unknown>) {
  const asked: unknown[] = []
  const steps = {
    advance: async () => await advance(),
    rollup: async (_db: unknown, opts?: { onlyDays?: unknown }) => {
      asked.push(opts?.onlyDays ?? null)
      return await rollup(opts)
    },
  } as unknown as Steps
  return { asked, result: runScheduledAggregateRollup(db, steps) }
}

describe('the aggregate rollup beside the Copilot input correction', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  it('works out its own days first, then the corrected stretch', async () => {
    const { asked, result } = run(async () => ({ state: 'convert', recompute: week }), async () => totals)
    expect(await result).toBe(totals)
    expect(asked).toEqual([null, week])
  })

  it('works out its own days when the correction fails', async () => {
    const { asked, result } = run(async () => { throw new Error('lock timeout') }, async () => totals)
    expect(await result).toBe(totals)
    expect(asked).toEqual([null])
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it('keeps its own days when the corrected stretch cannot be recomputed', async () => {
    const { asked, result } = run(async () => ({ state: 'convert', recompute: week }), async (opts) => {
      if (opts?.onlyDays) throw new Error('statement timeout')
      return totals
    })
    expect(await result).toBe(totals)
    expect(asked).toEqual([null, week])
  })

  it('still fails when its own days fail, and then corrects nothing', async () => {
    const advance = vi.fn(async () => ({ state: 'done', recompute: null }))
    const { result } = run(advance, async () => { throw new Error('down') })
    await expect(result).rejects.toThrow('down')
    expect(advance).not.toHaveBeenCalled()
  })
})
