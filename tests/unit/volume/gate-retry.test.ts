import { describe, expect, it, vi } from 'vitest'
import { routeTimeLimitMs, runGateRouteTimed, type RouteResult } from '../../integration/volume/harness'
import type { GateRoute } from '../../volume/routes'

const route = (extra: Partial<GateRoute> = {}) => ({ id: 'r', page: 'p', timeCeilingMs: 1_500, ...extra }) as GateRoute
const result = (ms: number, extra: Partial<RouteResult> = {}): RouteResult => ({
  id: 'r',
  page: 'p',
  error: null,
  ms,
  statements: 8,
  reads: 44,
  seqScans: [],
  watchedSeqScans: [],
  seqScanAt: [],
  maxPlanRows: 0,
  largestList: 0,
  bytes: 0,
  planErrors: [],
  slowestReads: [],
  slowestPlan: [],
  ...extra,
})

async function timed(r: GateRoute, ...runs: RouteResult[]) {
  const order: string[] = []
  const run = vi.fn(async (..._args: unknown[]) => {
    order.push('run')
    return runs.shift()!
  })
  const clearCache = vi.fn(() => order.push('clear'))
  const analyse = vi.fn(async (_c: unknown, _r: unknown, res: RouteResult, _s: unknown, ms: number) => {
    order.push(`analyse ${res.ms} at ${ms}`)
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const out = await runGateRouteTimed({} as never, r, {} as never, {} as never, run as never, clearCache, analyse)
    return {
      out,
      runs: run.mock.calls.length,
      deferred: run.mock.calls.map((c) => c[4]),
      cleared: clearCache.mock.calls.length,
      order,
      log: warn.mock.calls.map((c) => String(c[0])),
    }
  } finally {
    warn.mockRestore()
  }
}

describe('runGateRouteTimed', () => {
  it('a route within its limit runs once', async () => {
    const { out, runs, cleared } = await timed(route(), result(1_200))
    expect(runs).toBe(1)
    expect(cleared).toBe(0)
    expect(out.ms).toBe(1_200)
    expect(out.firstMs).toBeUndefined()
  })

  it('over its limit on a slow runner: timed again after clearing the cache, both timings logged', async () => {
    const { out, runs, cleared, log, order, deferred } = await timed(route(), result(1_565), result(1_160))
    expect(runs).toBe(2)
    expect(cleared).toBe(1)
    expect(deferred).toEqual([true, true])
    expect(order).toEqual(['run', 'clear', 'run', 'analyse 1565 at 1565'])
    expect(out.ms).toBe(1_160)
    expect(out.firstMs).toBe(1_565)
    expect(log.join('\n')).toMatch(/1565 ms, over its 1500 ms limit; timed again: 1160 ms/)
  })

  it('only the timing comes from the retry: plans, scans and sizes stay the first run\'s', async () => {
    const first = result(1_565, { seqScans: ['teammate'], largestList: 300, bytes: 9_000, reads: 44 })
    const again = result(1_160, { seqScans: [], largestList: 10, bytes: 100, reads: 44 })
    const { out } = await timed(route(), first, again)
    expect(out).toMatchObject({ ms: 1_160, firstMs: 1_565, seqScans: ['teammate'], largestList: 300, bytes: 9_000, reads: 44 })
  })

  it('really slow: over both times, so the gate still fails on the second timing', async () => {
    const { out } = await timed(route(), result(1_700), result(1_650))
    expect(out.ms).toBeGreaterThan(1_500)
    expect(out.firstMs).toBe(1_700)
  })

  it('a retry that sent fewer statements (a warm cache) does not count: the first result stands', async () => {
    const { out, log } = await timed(route(), result(1_565), result(40, { statements: 1 }))
    expect(out.ms).toBe(1_565)
    expect(out.firstMs).toBeUndefined()
    expect(log.join('\n')).toMatch(/not counted: 1 statements and 44 reads, not 8 and 44/)
  })

  it('a retry with the same statements but fewer reads (a batch that skipped one) does not count', async () => {
    const { out, log } = await timed(route(), result(1_565), result(900, { reads: 43 }))
    expect(out.ms).toBe(1_565)
    expect(out.firstMs).toBeUndefined()
    expect(log.join('\n')).toMatch(/not counted: 8 statements and 43 reads, not 8 and 44/)
  })

  it('a retry that errored does not count', async () => {
    const { out } = await timed(route(), result(1_565), result(10, { error: '500 boom' }))
    expect(out.ms).toBe(1_565)
  })

  it('a failed first run is not retried, nor is a route with no time limit (analysed as before)', async () => {
    expect((await timed(route(), result(2_000, { error: '500 boom' }))).runs).toBe(1)
    const unlimited = await timed(route({ timeCeilingMs: undefined }), result(9_000))
    expect(unlimited.runs).toBe(1)
    expect(unlimited.deferred).toEqual([undefined])
    expect(unlimited.order).toEqual(['run'])
  })

  it('the limit is the time ceiling or the export ceiling, whichever is lower', () => {
    expect(routeTimeLimitMs(route())).toBe(1_500)
    expect(routeTimeLimitMs(route({ timeCeilingMs: undefined, exportCeiling: { rows: 1, bytes: 1, ms: 4_000 } }))).toBe(4_000)
    expect(routeTimeLimitMs(route({ exportCeiling: { rows: 1, bytes: 1, ms: 1_000 } }))).toBe(1_000)
    expect(routeTimeLimitMs(route({ timeCeilingMs: undefined }))).toBeUndefined()
  })
})
