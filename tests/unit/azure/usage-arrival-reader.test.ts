// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { LogAnalyticsReader, buildUsageArrivalKql } from '../../../server/azure/reader'

type QueryResult = { status: string; tables: Array<{ columnDescriptors?: Array<{ name?: string }>; rows: unknown[][] }> }

const queryWorkspace = vi.fn(async (): Promise<QueryResult> => ({ status: 'Success', tables: [] }))

vi.mock('@azure/monitor-query', () => ({
  LogsQueryClient: class {
    queryWorkspace = queryWorkspace
  },
  LogsQueryResultStatus: { Success: 'Success' },
  Durations: { oneDay: 'P1D', sevenDays: 'P7D' },
}))
vi.mock('@azure/identity', () => ({ DefaultAzureCredential: vi.fn() }))

const ASK = { windowMinutes: 15, settleMinutes: 5, storedWindowMinutes: 20, timeoutMs: 7_000 }
const COLUMNS = ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt']
const AT = '2026-11-16T03:01:00.000Z'

function table(names: string[] | null, rows: unknown[][]): QueryResult {
  return {
    status: 'Success',
    tables: [{ ...(names ? { columnDescriptors: names.map((name) => ({ name })) } : {}), rows }],
  }
}

function lastCall(): { kql: string; duration: string; options: { serverTimeoutInSeconds: number; abortSignal: AbortSignal } } {
  const calls = queryWorkspace.mock.calls as unknown as Array<
    [string, string, { duration: string }, { serverTimeoutInSeconds: number; abortSignal: AbortSignal }]
  >
  const call = calls[calls.length - 1]!
  return { kql: call[1], duration: call[2].duration, options: call[3] }
}

beforeEach(() => {
  queryWorkspace.mockClear()
  queryWorkspace.mockResolvedValue(table(COLUMNS, [[152, 0, null]]))
})

describe('LogAnalyticsReader.usageArrival', () => {
  it('returns both counts from the one summarised row', async () => {
    queryWorkspace.mockResolvedValue(table(COLUMNS, [[152, 3, new Date(AT)]]))
    expect(await new LogAnalyticsReader('ws').usageArrival(ASK)).toEqual({
      records: 152,
      settledUsageRecords: 3,
      newestSettledUsageAt: AT,
    })
    expect(lastCall().kql).toBe(buildUsageArrivalKql(ASK))
  })

  it('bounds event time by the scheduled read\'s own reach, never by a single day', async () => {
    await new LogAnalyticsReader('ws').usageArrival(ASK)
    expect(lastCall().duration).toBe('P7D')
    await new LogAnalyticsReader('ws', { lookbackDays: 30 }).usageArrival(ASK)
    expect(lastCall().duration).toBe('P30D')
  })

  it('is bounded by the time the caller gives it, on both ends', async () => {
    await new LogAnalyticsReader('ws').usageArrival(ASK)
    const { options } = lastCall()
    expect(options.serverTimeoutInSeconds).toBe(7)
    expect(options.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('THROWS when the query did not succeed: "did not run" must never read as "nothing is waiting"', async () => {
    queryWorkspace.mockResolvedValue({ ...table(COLUMNS, [[152, 0, null]]), status: 'PartialFailure' })
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/did not succeed/)
  })

  it('THROWS when there is no result table', async () => {
    queryWorkspace.mockResolvedValue({ status: 'Success', tables: [] })
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/no result table/)
  })

  it('THROWS when the usage column is missing or renamed, instead of reading it as zero', async () => {
    queryWorkspace.mockResolvedValue(table(['Records', 'NewestSettledUsageAt'], [[152, null]]))
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/SettledUsageRecords/)
    queryWorkspace.mockResolvedValue(table(['Records', 'UsageRecords', 'NewestSettledUsageAt'], [[152, 0, null]]))
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/SettledUsageRecords/)
  })

  it('THROWS on a value that is not a number', async () => {
    queryWorkspace.mockResolvedValue(table(COLUMNS, [[152, null, null]]))
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/unusable SettledUsageRecords/)
    queryWorkspace.mockResolvedValue(table(COLUMNS, [[152, 2, null]]))
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/unusable NewestSettledUsageAt/)
  })

  it('with no column names, trusts the positional order only for a row of exactly the projected width', async () => {
    queryWorkspace.mockResolvedValue(table(null, [[152, 2, AT]]))
    expect(await new LogAnalyticsReader('ws').usageArrival(ASK)).toEqual({
      records: 152,
      settledUsageRecords: 2,
      newestSettledUsageAt: AT,
    })
    queryWorkspace.mockResolvedValue(table(null, [[152, 2]]))
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/no usable columns/)
    queryWorkspace.mockResolvedValue(table(null, [[152, 2, AT, 9]]))
    await expect(new LogAnalyticsReader('ws').usageArrival(ASK)).rejects.toThrow(/no usable columns/)
  })
})
