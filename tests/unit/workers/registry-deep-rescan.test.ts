import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getWorker } from '../../../server/workers/registry'

const { runReadJoiner, selectJoinableInstances, recordJoinerSelectionCap } =
  vi.hoisted(() => ({
    runReadJoiner: vi.fn(async () => ({ deepRescan: false })),
    selectJoinableInstances: vi.fn(async () => ({ ids: ['inst-1'], capHit: null as number | null })),
    recordJoinerSelectionCap: vi.fn(async () => ({ raised: 0, skippedExisting: 0, autoResolved: 0 })),
  }))

vi.mock('../../../server/workers/azure-monitor-reader', () => ({
  runReadJoiner,
  selectJoinableInstances,
  recordJoinerSelectionCap,
}))
const { getTelemetryReader } = vi.hoisted(() => ({
  getTelemetryReader: vi.fn((_opts?: { lookbackDays?: number }) => ({ getSessionUsage: async () => [] })),
}))
vi.mock('../../../server/azure/reader', async () => {
  const actual = await vi.importActual<typeof import('../../../server/azure/reader')>('../../../server/azure/reader')
  return {
    getTelemetryReader,
    resolveLookbackDays: actual.resolveLookbackDays,
    emptyParseCounters: actual.emptyParseCounters,
  }
})

const fakeDb = {} as never

function azureMonitorRead() {
  const entry = getWorker('azure-monitor-read')
  if (!entry) throw new Error('azure-monitor-read not registered')
  return entry
}

function threadedDeepRescan(): boolean {
  expect(runReadJoiner).toHaveBeenCalledTimes(1)
  const opts = runReadJoiner.mock.calls[0]![2] as { deepRescan?: boolean }
  return opts.deepRescan!
}

describe('registry azure-monitor-read — deepRescan threading', () => {
  beforeEach(() => {
    runReadJoiner.mockClear()
    selectJoinableInstances.mockClear()
    selectJoinableInstances.mockResolvedValue({ ids: ['inst-1'], capHit: null })
  })

  it('forces deepRescan=true from ctx.opts.deepRescan', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null, opts: { deepRescan: true } })
    expect(threadedDeepRescan()).toBe(true)
  })

  it('honours an explicit ctx.opts.deepRescan=false', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null, opts: { deepRescan: false } })
    expect(threadedDeepRescan()).toBe(false)
  })

  it('never deep-reads on an unforced tick: no opts, no ctx.opts, no ctx', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null })
    expect(threadedDeepRescan()).toBe(false)
    runReadJoiner.mockClear()
    await azureMonitorRead().run(fakeDb, { runId: null, opts: undefined })
    expect(threadedDeepRescan()).toBe(false)
    runReadJoiner.mockClear()
    await azureMonitorRead().run(fakeDb)
    expect(threadedDeepRescan()).toBe(false)
  })
})

describe('registry azure-monitor-read — selection cap-hit + recovery threading', () => {
  beforeEach(() => {
    getTelemetryReader.mockClear()
    runReadJoiner.mockClear()
    selectJoinableInstances.mockClear()
    recordJoinerSelectionCap.mockClear()
    selectJoinableInstances.mockResolvedValue({ ids: ['inst-1'], capHit: null })
  })

  it('reports the cap hit to the SIGNAL recorder, not only to worker_run.result', async () => {
    selectJoinableInstances.mockResolvedValue({ ids: ['inst-1'], capHit: 500 })
    await azureMonitorRead().run(fakeDb, { runId: null })
    expect(recordJoinerSelectionCap).toHaveBeenCalledWith(fakeDb, 500)
  })

  it('reports null on an uncapped run, which is what CLEARS an open signal', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null })
    expect(recordJoinerSelectionCap).toHaveBeenCalledWith(fakeDb, null)
  })

  it('an operator sessionIds override never touches the signal (it ran no selection)', async () => {
    await azureMonitorRead().run(fakeDb, {
      runId: null,
      opts: { sessionIds: ['11111111-1111-4111-8111-111111111111'] },
    })
    expect(recordJoinerSelectionCap).not.toHaveBeenCalled()
  })

  it('a failing signal recorder never fails the tick (observability is fenced)', async () => {
    recordJoinerSelectionCap.mockRejectedValueOnce(new Error('inbox is down'))
    await expect(azureMonitorRead().run(fakeDb, { runId: null })).resolves.toBeDefined()
    expect(runReadJoiner).toHaveBeenCalledTimes(1)
  })

  it('threads the selection cap hit into runReadJoiner (so it reaches worker_run.result)', async () => {
    selectJoinableInstances.mockResolvedValue({ ids: ['inst-1'], capHit: 500 })
    await azureMonitorRead().run(fakeDb, { runId: null })
    const opts = runReadJoiner.mock.calls[0]![2] as { selectionCapHit?: number | null }
    expect(opts.selectionCapHit).toBe(500)
  })

  it('passes null when the cap was not hit', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null })
    const opts = runReadJoiner.mock.calls[0]![2] as { selectionCapHit?: number | null }
    expect(opts.selectionCapHit).toBeNull()
  })

  it('RECOVERY: threads the operator lookbackDays into the reader and reports what was applied', async () => {
    await azureMonitorRead().run(fakeDb, {
      runId: null,
      opts: { lookbackDays: 90, sessionIds: ['11111111-1111-4111-8111-111111111111'] },
    })
    expect(getTelemetryReader).toHaveBeenCalledWith({ lookbackDays: 90 })
    const opts = runReadJoiner.mock.calls[0]![2] as { scoped?: boolean; sessionIds?: string[] }
    expect(opts.scoped).toBe(true)
  })

  it('RECOVERY: an operator sessionIds override REPLACES the scheduled selection', async () => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    await azureMonitorRead().run(fakeDb, { runId: null, opts: { sessionIds: ids, lookbackDays: 30 } })
    expect(selectJoinableInstances).not.toHaveBeenCalled()
    const opts = runReadJoiner.mock.calls[0]![2] as { sessionIds?: string[]; selectionCapHit?: number | null }
    expect(opts.sessionIds).toEqual(ids)
    expect(opts.selectionCapHit).toBeNull()
  })

  it('a normal tick builds an UNWIDENED reader and is not marked scoped', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null })
    expect(getTelemetryReader).toHaveBeenCalledWith({ lookbackDays: undefined })
    const opts = runReadJoiner.mock.calls[0]![2] as { scoped?: boolean }
    expect(opts.scoped).toBe(false)
  })

  it('ZERO-SESSION branch: returns a well-formed result with no cap hit and never joins', async () => {
    selectJoinableInstances.mockResolvedValue({ ids: [], capHit: null })
    const res = (await azureMonitorRead().run(fakeDb, { runId: null })) as Record<string, unknown>
    expect(runReadJoiner).not.toHaveBeenCalled()
    expect(res.sessionsProcessed).toBe(0)
    expect(res.selectionCapHit).toBeNull()
    expect(res.deepRescan).toBe(false)
    expect(res.lookbackDaysApplied).toBeNull()
    expect(res.scoped).toBe(false)
  })

  it('ZERO-SESSION branch: reports EVERY JoinResult field, never omits one (UF-22)', async () => {
    selectJoinableInstances.mockResolvedValue({ ids: [], capHit: null })
    const res = (await azureMonitorRead().run(fakeDb, { runId: null })) as Record<string, unknown>
    expect(res.staleDismissalsReturned).toBe(0)
    expect(res.telemetryOnlySpend).toEqual([])
    expect(res.parseCounters).toEqual({
      skippedNoTimestamp: 0,
      rejectedClaudeSessionId: 0,
      rejectedModel: 0,
      rejectedProjectCodeHash: 0,
      rejectedActivity: 0,
      rejectedSourceRunId: 0,
      rejectedEmittingEmail: 0,
      rejectedOrganizationId: 0,
      rejectedQuerySource: 0,
      rejectedAmount: 0,
    })
    expect(res.devicesSelected).toBe(0)
    expect(res.devicesAttempted).toBe(0)
    expect(res.deadlineHit).toBe(false)
    expect(res.oldestReadAgeMinutes).toBeNull()
    expect(res.devicesNeverRead).toBe(0)
    expect(res.rotationStampFailed).toBe(false)
    expect(res.heapUsedPeakMb).toBeNull()
  })
})

describe('registry azure-monitor-read — the joiner deadline is measured from the tick start', () => {
  beforeEach(() => {
    runReadJoiner.mockClear()
    selectJoinableInstances.mockClear()
  })

  it('passes the time the tick BEGAN — before the coverage probe and the selection — as startedAtMs', async () => {
    let nowMs = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    selectJoinableInstances.mockImplementationOnce(async () => {
      nowMs += 9_000
      return { ids: ['inst-1'], capHit: null }
    })
    try {
      await azureMonitorRead().run(fakeDb, { runId: null })
    } finally {
      clock.mockRestore()
    }
    const opts = runReadJoiner.mock.calls[0]![2] as { startedAtMs?: number }
    expect(opts.startedAtMs).toBe(1_000_000)
  })
})

describe('registry azure-monitor-read — which runs stamp the read rotation (mig 0149)', () => {
  beforeEach(() => {
    runReadJoiner.mockClear()
    selectJoinableInstances.mockClear()
    selectJoinableInstances.mockResolvedValue({ ids: ['inst-1'], capHit: null })
  })

  function threadedStamp(): boolean | undefined {
    expect(runReadJoiner).toHaveBeenCalledTimes(1)
    return (runReadJoiner.mock.calls[0]![2] as { stampReadAt?: boolean }).stampReadAt
  }

  it('the scheduled tick stamps', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null })
    expect(threadedStamp()).toBe(true)
  })

  it('an operator-scoped run does not', async () => {
    await azureMonitorRead().run(fakeDb, {
      runId: null,
      opts: { sessionIds: ['11111111-1111-4111-8111-111111111111'] },
    })
    expect(threadedStamp()).toBe(false)
  })

  it('a forced deep read does not, even over the scheduled selection', async () => {
    await azureMonitorRead().run(fakeDb, { runId: null, opts: { deepRescan: true } })
    expect(threadedStamp()).toBe(false)
  })
})
