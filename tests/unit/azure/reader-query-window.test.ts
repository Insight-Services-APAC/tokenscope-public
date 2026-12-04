// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  LogAnalyticsReader,
  isoDuration,
  buildSessionUsageKql,
  buildSessionUsageKqlGenAI,
  buildSignalUsageKql,
  eventWindowClause,
  WINDOWED_QUERY_TIMEOUT_S,
  JOINER_QUERY_TIMEOUT_S,
  JOINER_QUERY_ABORT_MS,
} from '../../../server/azure/reader'

const queryWorkspace = vi.fn(async () => ({
  status: 'Success',
  tables: [{ columnDescriptors: [], rows: [] }],
}))

vi.mock('@azure/monitor-query', () => ({
  LogsQueryClient: class {
    queryWorkspace = queryWorkspace
  },
  LogsQueryResultStatus: { Success: 'Success' },
  Durations: { oneDay: 'P1D', sevenDays: 'P7D' },
}))
vi.mock('@azure/identity', () => ({
  DefaultAzureCredential: vi.fn(),
}))

const SID = '11111111-1111-4111-8111-111111111111'
const DURATIONS = { oneDay: 'P1D', sevenDays: 'P7D' }

function sentDurations(): string[] {
  return queryWorkspace.mock.calls.map((c) => (c as unknown as [string, string, { duration: string }])[2].duration)
}

beforeEach(() => {
  queryWorkspace.mockClear()
})

describe('LogAnalyticsReader — emitted query window', () => {
  it('defaults to a 7-day outer bound', async () => {
    const reader = new LogAnalyticsReader('ws', {})
    await reader.getSessionUsage(SID)
    expect(sentDurations()).toContain('P7D')
  })

  it('HONOURS a widened recovery window — the clamp that made a backlog look unrecoverable', async () => {
    const reader = new LogAnalyticsReader('ws', { lookbackDays: 90 })
    await reader.getSessionUsage(SID)
    expect(sentDurations().every((d) => d === 'P90D')).toBe(true)
  })

  it('applies the window to the SIGNAL query too (both read paths, one bound)', async () => {
    const reader = new LogAnalyticsReader('ws', { lookbackDays: 30 })
    await reader.getSignalUsage(SID)
    expect(sentDurations()).toContain('P30D')
  })

  it('keeps the 1-day fast path', async () => {
    const reader = new LogAnalyticsReader('ws', { lookbackDays: 1 })
    await reader.getSessionUsage(SID)
    expect(sentDurations()).toContain('P1D')
  })

  it('applies the window to the native-GenAI query too (the third call site)', async () => {
    const saved = process.env.NUXT_COPILOT_NATIVE_OTEL
    process.env.NUXT_COPILOT_NATIVE_OTEL = 'true'
    try {
      const reader = new LogAnalyticsReader('ws', { lookbackDays: 90 })
      await reader.getSessionUsage(SID)
      const sent = sentDurations()
      expect(sent.length).toBe(2)
      expect(sent.every((d) => d === 'P90D')).toBe(true)
    } finally {
      if (saved === undefined) delete process.env.NUXT_COPILOT_NATIVE_OTEL
      else process.env.NUXT_COPILOT_NATIVE_OTEL = saved
    }
  })

  it('THE EVIDENCE INVARIANT: what it reports applied is what it actually sent', async () => {
    for (const lookbackDays of [undefined, 1, 7, 30, 90, 1000, 0]) {
      queryWorkspace.mockClear()
      const reader = new LogAnalyticsReader('ws', { lookbackDays })
      await reader.getSessionUsage(SID)
      const expected = isoDuration(reader.appliedLookbackDays, DURATIONS)
      expect(sentDurations().every((d) => d === expected)).toBe(true)
    }
  })
})

describe('LogAnalyticsReader — an instance-day window', () => {
  const from = new Date('2026-09-26T08:26:00.000Z')
  const to = new Date('2026-09-27T08:26:00.000Z')

  it('sends the window itself as the timespan on every call site, not a lookback from now', async () => {
    const saved = process.env.NUXT_COPILOT_NATIVE_OTEL
    process.env.NUXT_COPILOT_NATIVE_OTEL = 'true'
    try {
      const reader = new LogAnalyticsReader('ws', { lookbackDays: 7 })
      await reader.getSessionUsage(SID, undefined, undefined, { from, to })
      await reader.getSignalUsage(SID, undefined, undefined, { from, to })
      const spans = queryWorkspace.mock.calls.map((c) => (c as unknown as [string, string, unknown])[2])
      expect(spans).toHaveLength(3)
      for (const span of spans) expect(span).toEqual({ startTime: from, endTime: to })
      const options = queryWorkspace.mock.calls.map((c) => (c as unknown as [string, string, unknown, unknown])[3])
      for (const o of options) {
        expect(o).toEqual({ serverTimeoutInSeconds: WINDOWED_QUERY_TIMEOUT_S, abortSignal: expect.any(AbortSignal) })
      }
      const kql = queryWorkspace.mock.calls.map((c) => (c as unknown as [string, string])[1])
      for (const q of kql) expect(q).toContain(eventWindowClause({ from, to }))
    } finally {
      if (saved === undefined) delete process.env.NUXT_COPILOT_NATIVE_OTEL
      else process.env.NUXT_COPILOT_NATIVE_OTEL = saved
    }
  })

  it('bounds every KQL lane with >= from and < to', () => {
    const closed = eventWindowClause({ from, to })
    expect(closed).toBe(
      '| where TimeGenerated >= datetime(2026-09-26T08:26:00.000Z) and TimeGenerated < datetime(2026-09-27T08:26:00.000Z)',
    )
    expect(eventWindowClause(undefined)).toBe('')
    for (const kql of [
      buildSessionUsageKql(SID, undefined, { from, to }),
      buildSessionUsageKqlGenAI(SID, undefined, { from, to }),
      buildSignalUsageKql(SID, undefined, { from, to }),
    ]) {
      expect(kql).toContain(closed)
    }
  })
})

describe('LogAnalyticsReader — every joiner query is bounded', () => {
  it('sends a 40 s server timeout and a fresh 45 s client abort on the usage, GenAI and signal queries', async () => {
    const saved = process.env.NUXT_COPILOT_NATIVE_OTEL
    process.env.NUXT_COPILOT_NATIVE_OTEL = 'true'
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      const reader = new LogAnalyticsReader('ws', {})
      await reader.getSessionUsage(SID, new Date('2026-10-01T00:00:00Z'))
      await reader.getSignalUsage(SID, new Date('2026-10-01T00:00:00Z'))
      const options = queryWorkspace.mock.calls.map(
        (c) => (c as unknown as [string, string, unknown, { serverTimeoutInSeconds: number; abortSignal: AbortSignal }])[3],
      )
      expect(options).toHaveLength(3)
      for (const o of options) {
        expect(o.serverTimeoutInSeconds).toBe(JOINER_QUERY_TIMEOUT_S)
        expect(o.abortSignal).toBeInstanceOf(AbortSignal)
      }
      expect(JOINER_QUERY_TIMEOUT_S).toBe(40)
      expect(JOINER_QUERY_ABORT_MS).toBe(45_000)
      expect(new Set(options.map((o) => o.abortSignal)).size).toBe(3)
      expect(timeout.mock.calls).toEqual([[JOINER_QUERY_ABORT_MS], [JOINER_QUERY_ABORT_MS], [JOINER_QUERY_ABORT_MS]])
    } finally {
      timeout.mockRestore()
      if (saved === undefined) delete process.env.NUXT_COPILOT_NATIVE_OTEL
      else process.env.NUXT_COPILOT_NATIVE_OTEL = saved
    }
  })

  it('a query the client aborts is a thrown read, which the joiner counts as that device\'s error', async () => {
    queryWorkspace.mockImplementationOnce(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    const reader = new LogAnalyticsReader('ws', {})
    await expect(reader.getSessionUsage(SID, new Date('2026-10-01T00:00:00Z'))).rejects.toThrow(/timeout/)
  })
})

describe('getTelemetryReader — the wire from the signed option to the reader', () => {
  it('forwards lookbackDays to the LogAnalyticsReader it builds', async () => {
    const saved = { ...process.env }
    process.env.NUXT_TELEMETRY_READER = 'log-analytics'
    process.env.NUXT_LOG_ANALYTICS_WORKSPACE_ID = 'ws-test'
    try {
      const { getTelemetryReader } = await import('../../../server/azure/reader')
      expect(getTelemetryReader({ lookbackDays: 90 }).appliedLookbackDays).toBe(90)
      expect(getTelemetryReader().appliedLookbackDays).toBe(7)
    } finally {
      process.env = saved
    }
  })
})
