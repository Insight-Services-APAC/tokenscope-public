import { describe, it, expect } from 'vitest'
import { drainRefreshQueue, planRollupUnits } from '../../../server/workers/usage-rollup'
import { render, type Issued } from '../server/sql-capture'

const TEAMMATE = '9a1e0000-0000-4000-8000-000000000001'
const STAMP = '2026-11-20 10:00:00.123456+00'

describe('drainRefreshQueue', () => {
  it('deletes the request only on the stamp it read, as the last statement of the recompute transaction', async () => {
    const inTx: Issued[] = []
    const db = {
      execute: async (q: never) => {
        const one = render(q)
        return one.text.includes('FROM usage_rollup_refresh') ? [{ teammate_id: TEAMMATE, requested_at: STAMP }] : []
      },
      transaction: async (cb: (tx: unknown) => Promise<unknown>) =>
        await cb({
          execute: async (q: never) => {
            inTx.push(render(q))
            return []
          },
        }),
    }
    expect(await drainRefreshQueue(db as never)).toBe(1)
    const consume = inTx.filter((s) => s.text.includes('DELETE FROM usage_rollup_refresh'))
    expect(consume).toHaveLength(1)
    expect(consume[0]!.text).toMatch(/requested_at = \$2::timestamptz/)
    expect(consume[0]!.text).not.toMatch(/requested_at\s*(<|<=|>|>=)/)
    expect(consume[0]!.params).toEqual([TEAMMATE, STAMP])
    expect(inTx[inTx.length - 1]).toBe(consume[0])
  })
})

describe('planRollupUnits in backfill mode', () => {
  const base = { isBackfill: true, windowDays: [], maxChunks: 1 }

  it('rebuilds a signalled day that already has rows as its whole day, never as a tool slice', () => {
    const plan = planRollupUnits({
      ...base,
      missing: ['2026-06-01'],
      signalSlices: [{ day: '2026-06-03', tool: 'claude-code' }],
    })
    expect(plan.units).toEqual([
      { day: '2026-06-01', tool: null },
      { day: '2026-06-03', tool: null },
    ])
  })

  it('caps the missing days but never the signalled ones', () => {
    const plan = planRollupUnits({
      ...base,
      maxChunks: 1,
      missing: Array.from({ length: 31 }, (_, i) => `2026-07-${String(i + 1).padStart(2, '0')}`),
      signalSlices: [{ day: '2026-06-03', tool: 'claude-code' }],
    })
    expect(plan.units).toHaveLength(11)
    expect(plan.units[0]).toEqual({ day: '2026-06-03', tool: null })
    expect(plan.backfillHasRemainder).toBe(true)
  })

  it('outside backfill a single signalled tool stays a slice of its own', () => {
    const plan = planRollupUnits({
      isBackfill: false,
      missing: [],
      windowDays: ['2026-06-01'],
      maxChunks: 4,
      signalSlices: [{ day: '2026-06-03', tool: 'claude-code' }],
    })
    expect(plan.units).toContainEqual({ day: '2026-06-03', tool: 'claude-code' })
  })
})
