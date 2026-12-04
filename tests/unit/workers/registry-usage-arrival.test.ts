import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SourceCoverage } from '../../../server/azure/dcr-metrics'
import { getWorker } from '../../../server/workers/registry'

const ARRIVED: SourceCoverage = {
  status: 'rows-arrived',
  rowsReceived: 140,
  rowsDropped: 0,
  transformationErrors: 0,
  windowMinutes: 15,
}

const { runReadJoiner, selectJoinableInstances, recordJoinerSelectionCap, usageArrival, getTelemetryReader, readSourceCoverage } =
  vi.hoisted(() => {
    const usageArrival = vi.fn(
      async (_opts: {
        windowMinutes: number
        settleMinutes: number
        storedWindowMinutes: number
        timeoutMs: number
      }): Promise<{ records: number; settledUsageRecords: number; newestSettledUsageAt: string | null }> => ({
        records: 152,
        settledUsageRecords: 0,
        newestSettledUsageAt: null,
      }),
    )
    return {
      runReadJoiner: vi.fn(async (_db: unknown, _reader: unknown, opts: { sourceCoverage?: unknown }) => ({
        attributionRowsWritten: 0,
        sourceCoverage: opts.sourceCoverage ?? null,
      })),
      selectJoinableInstances: vi.fn(async () => ({ ids: ['inst-1'], capHit: null as number | null })),
      recordJoinerSelectionCap: vi.fn(async () => ({ raised: 0, skippedExisting: 0, autoResolved: 0 })),
      usageArrival,
      getTelemetryReader: vi.fn((_opts?: { lookbackDays?: number }) => ({ getSessionUsage: async () => [], usageArrival })),
      readSourceCoverage: vi.fn(async (): Promise<unknown> => null),
    }
  })

vi.mock('../../../server/workers/azure-monitor-reader', () => ({
  runReadJoiner,
  selectJoinableInstances,
  recordJoinerSelectionCap,
}))
vi.mock('../../../server/azure/reader', async () => {
  const actual = await vi.importActual<typeof import('../../../server/azure/reader')>('../../../server/azure/reader')
  return {
    getTelemetryReader,
    resolveLookbackDays: actual.resolveLookbackDays,
    emptyParseCounters: actual.emptyParseCounters,
  }
})
vi.mock('../../../server/azure/dcr-metrics', async () => {
  const actual = await vi.importActual<typeof import('../../../server/azure/dcr-metrics')>('../../../server/azure/dcr-metrics')
  return { ...actual, readSourceCoverage }
})

const fakeDb = {} as never

const ASKED = { windowMinutes: 15, settleMinutes: 5, storedWindowMinutes: 16, timeoutMs: 10_000 }

async function tick(opts?: Record<string, unknown>): Promise<{ sourceCoverage: SourceCoverage | null }> {
  const entry = getWorker('azure-monitor-read')
  if (!entry) throw new Error('azure-monitor-read not registered')
  return (await entry.run(fakeDb, { runId: null, opts })) as { sourceCoverage: SourceCoverage | null }
}

beforeEach(() => {
  runReadJoiner.mockClear()
  getTelemetryReader.mockClear()
  usageArrival.mockClear()
  usageArrival.mockResolvedValue({ records: 152, settledUsageRecords: 0, newestSettledUsageAt: null })
  selectJoinableInstances.mockResolvedValue({ ids: ['inst-1'], capHit: null })
  readSourceCoverage.mockClear()
  readSourceCoverage.mockResolvedValue(ARRIVED)
  runReadJoiner.mockImplementation(async (_db, _reader, opts) => ({
    attributionRowsWritten: 0,
    sourceCoverage: opts.sourceCoverage ?? null,
  }))
})

describe('registry azure-monitor-read — what arrived, on a run that wrote nothing', () => {
  it('rows arrived, none is token usage waiting: the run records no-usage-waiting', async () => {
    const result = await tick()
    expect(result.sourceCoverage).toMatchObject({
      status: 'no-usage-waiting',
      rowsReceived: 140,
      usageArrival: { records: 152, settledUsageRecords: 0, newestSettledUsageAt: null },
    })
    expect(usageArrival).toHaveBeenCalledExactlyOnceWith(ASKED)
    expect(getTelemetryReader).toHaveBeenCalledTimes(1)
  })

  it('token usage is waiting: the run still records rows-arrived', async () => {
    const waiting = { records: 152, settledUsageRecords: 3, newestSettledUsageAt: '2026-11-16T03:01:00.000Z' }
    usageArrival.mockResolvedValue(waiting)
    const result = await tick()
    expect(result.sourceCoverage).toMatchObject({ status: 'rows-arrived', usageArrival: waiting })
  })

  it('the count fails: rows-arrived stands, the run says it could not tell, and the tick still succeeds', async () => {
    usageArrival.mockRejectedValue(new Error('Log Analytics usage-arrival query did not succeed (status=PartialFailure)'))
    const result = await tick()
    expect(result.sourceCoverage).toMatchObject({ status: 'rows-arrived', usageArrival: null })
  })

  it('a run that WROTE rows is not asked: it is not part of a zero-write streak', async () => {
    runReadJoiner.mockImplementation(async (_db, _reader, opts) => ({
      attributionRowsWritten: 12,
      sourceCoverage: opts.sourceCoverage ?? null,
    }))
    const result = await tick()
    expect(usageArrival).not.toHaveBeenCalled()
    expect(result.sourceCoverage).toEqual(ARRIVED)
  })

  it('nothing arrived, or the probe could not measure: not asked, verdict untouched', async () => {
    const empty: SourceCoverage = { ...ARRIVED, status: 'no-rows', rowsReceived: 0 }
    readSourceCoverage.mockResolvedValue(empty)
    expect((await tick()).sourceCoverage).toEqual(empty)
    const unknown: SourceCoverage = { ...ARRIVED, status: 'unknown', rowsReceived: null, reason: 'forbidden' }
    readSourceCoverage.mockResolvedValue(unknown)
    expect((await tick()).sourceCoverage).toEqual(unknown)
    expect(usageArrival).not.toHaveBeenCalled()
  })

  it('an operator\'s scoped run takes no verdict at all, so there is nothing to ask about', async () => {
    const result = await tick({ sessionIds: ['11111111-1111-4111-8111-111111111111'] })
    expect(readSourceCoverage).not.toHaveBeenCalled()
    expect(usageArrival).not.toHaveBeenCalled()
    expect(result.sourceCoverage).toBeNull()
  })
})

describe('registry azure-monitor-read — a tick that selected no device', () => {
  beforeEach(() => {
    selectJoinableInstances.mockResolvedValue({ ids: [], capHit: null })
  })

  it('usage waiting from devices nobody selected keeps rows-arrived (the selection dead zone still pages)', async () => {
    usageArrival.mockResolvedValue({ records: 60, settledUsageRecords: 9, newestSettledUsageAt: '2026-11-16T03:01:00.000Z' })
    const result = await tick()
    expect(runReadJoiner).not.toHaveBeenCalled()
    expect(result.sourceCoverage).toMatchObject({ status: 'rows-arrived', usageArrival: { settledUsageRecords: 9 } })
  })

  it('rows arrived and none is usage: the empty tick records no-usage-waiting too', async () => {
    const result = await tick()
    expect(runReadJoiner).not.toHaveBeenCalled()
    expect(result.sourceCoverage).toMatchObject({ status: 'no-usage-waiting' })
    expect(usageArrival).toHaveBeenCalledExactlyOnceWith(ASKED)
  })
})

describe('registry azure-monitor-read — the count never costs the tick its budget', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function clockAfterStart(elapsedMs: number): void {
    let first = true
    vi.spyOn(Date, 'now').mockImplementation(() => {
      if (first) {
        first = false
        return 0
      }
      return elapsedMs
    })
  }

  it('a read that used nearly the whole dispatch budget skips the count: rows-arrived stands', async () => {
    clockAfterStart(195_000)
    const result = await tick()
    expect(usageArrival).not.toHaveBeenCalled()
    expect(result.sourceCoverage).toEqual(ARRIVED)
  })

  it('with less than the full time left, the count is given only what is left after the reserve', async () => {
    clockAfterStart(185_000)
    await tick()
    expect(usageArrival).toHaveBeenCalledExactlyOnceWith({ ...ASKED, storedWindowMinutes: 19, timeoutMs: 5_000 })
  })
})
