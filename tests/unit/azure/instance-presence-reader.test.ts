// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { LocalCollectorReader, LogAnalyticsReader, type UsageRecord } from '../../../server/azure/reader'

const queryWorkspace = vi.fn(async () => ({
  status: 'Success',
  tables: [
    {
      columnDescriptors: [
        { name: 'Records' },
        { name: 'UsageRecords' },
        { name: 'FirstSeen' },
        { name: 'LastSeen' },
      ],
      rows: [[912, 900, new Date('2026-07-16T01:00:00Z'), new Date('2026-07-24T09:30:00Z')]],
    },
  ],
}))

vi.mock('@azure/monitor-query', () => ({
  LogsQueryClient: class {
    queryWorkspace = queryWorkspace
  },
  LogsQueryResultStatus: { Success: 'Success' },
  Durations: { oneDay: 'P1D', sevenDays: 'P7D' },
}))
vi.mock('@azure/identity', () => ({ DefaultAzureCredential: vi.fn() }))

const ID = '11111111-1111-4111-8111-111111111111'

function lastDuration(): string {
  const calls = queryWorkspace.mock.calls as unknown as Array<[string, string, { duration: string }]>
  return calls[calls.length - 1]![2].duration
}
function lastKql(): string {
  const calls = queryWorkspace.mock.calls as unknown as Array<[string, string, { duration: string }]>
  return calls[calls.length - 1]![1]
}

beforeEach(() => {
  queryWorkspace.mockClear()
  queryWorkspace.mockResolvedValue({
    status: 'Success',
    tables: [
      {
        columnDescriptors: [
          { name: 'Records' },
          { name: 'UsageRecords' },
          { name: 'FirstSeen' },
          { name: 'LastSeen' },
        ],
        rows: [[912, 900, new Date('2026-07-16T01:00:00Z'), new Date('2026-07-24T09:30:00Z')]],
      },
    ],
  })
})

describe('LogAnalyticsReader.instancePresence', () => {
  it('returns the counts and the seen-range', async () => {
    const reader = new LogAnalyticsReader('ws', {})
    expect(await reader.instancePresence(ID, 168)).toEqual({
      records: 912,
      usageRecords: 900,
      firstSeen: '2026-07-16T01:00:00.000Z',
      lastSeen: '2026-07-24T09:30:00.000Z',
    })
  })

  it('sends a query duration covering the WHOLE requested window', async () => {
    const reader = new LogAnalyticsReader('ws', {})
    await reader.instancePresence(ID, 168)
    expect(lastDuration()).toBe('PT168H')
    expect(lastKql()).toContain('ago(168h)')
  })

  it('ignores the reader\'s configured lookbackDays — the caller\'s window wins', async () => {
    const reader = new LogAnalyticsReader('ws', { lookbackDays: 7 })
    await reader.instancePresence(ID, 720)
    expect(lastDuration()).toBe('PT720H')
  })

  it('clamps an absurd window to the retention ceiling rather than sending it', async () => {
    const reader = new LogAnalyticsReader('ws', {})
    await reader.instancePresence(ID, 99_999)
    expect(lastDuration()).toBe(`PT${24 * 90}H`)
  })

  it('THROWS on a non-success status — never degrades to zeroes', async () => {
    queryWorkspace.mockResolvedValue({ status: 'PartialFailure', tables: [] } as never)
    const reader = new LogAnalyticsReader('ws', {})
    await expect(reader.instancePresence(ID, 24)).rejects.toThrow(/did not succeed/)
  })

  it('THROWS when the result carries no table — also not evidence of absence', async () => {
    queryWorkspace.mockResolvedValue({ status: 'Success', tables: [] } as never)
    const reader = new LogAnalyticsReader('ws', {})
    await expect(reader.instancePresence(ID, 24)).rejects.toThrow(/no result table/)
  })

  it('reads a genuine empty workspace as zeroes (a row of zeroes IS an answer)', async () => {
    queryWorkspace.mockResolvedValue({
      status: 'Success',
      tables: [
        {
          columnDescriptors: [
            { name: 'Records' },
            { name: 'UsageRecords' },
            { name: 'FirstSeen' },
            { name: 'LastSeen' },
          ],
          rows: [[0, 0, null, null]],
        },
      ],
    } as never)
    const reader = new LogAnalyticsReader('ws', {})
    expect(await reader.instancePresence(ID, 24)).toEqual({
      records: 0,
      usageRecords: 0,
      firstSeen: null,
      lastSeen: null,
    })
  })

  it('falls back to the positional projection when the table carries no column names', async () => {
    queryWorkspace.mockResolvedValue({
      status: 'Success',
      tables: [{ columnDescriptors: [], rows: [[7, 3, null, null]] }],
    } as never)
    const reader = new LogAnalyticsReader('ws', {})
    const r = await reader.instancePresence(ID, 24)
    expect(r.records).toBe(7)
    expect(r.usageRecords).toBe(3)
  })

  it('falls back when descriptors EXIST but carry no usable names — a zero here is a verdict', async () => {
    queryWorkspace.mockResolvedValue({
      status: 'Success',
      tables: [
        {
          columnDescriptors: [{ name: undefined }, { name: undefined }, { name: undefined }, { name: undefined }],
          rows: [[7, 3, null, null]],
        },
      ],
    } as never)
    const reader = new LogAnalyticsReader('ws', {})
    const r = await reader.instancePresence(ID, 24)
    expect(r.records).toBe(7)
    expect(r.usageRecords).toBe(3)
  })

  it('refuses a non-UUID-shaped instance id before it can reach the KQL', async () => {
    const reader = new LogAnalyticsReader('ws', {})
    await expect(reader.instancePresence("' or '1'='1", 24)).rejects.toThrow(/UUID-shaped/)
    expect(queryWorkspace).not.toHaveBeenCalled()
  })
})

function localReaderReturning(usage: UsageRecord[]): LocalCollectorReader {
  const reader = new LocalCollectorReader('http://unused.invalid')
  Object.defineProperty(reader, 'getSessionUsage', { value: async () => usage })
  return reader
}
function usageAt(hoursAgo: number): UsageRecord {
  return {
    tokens: 10,
    tokenType: 'input',
    model: 'm',
    tsEvent: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
  }
}

describe('LocalCollectorReader.instancePresence', () => {
  it('counts only records INSIDE the window', async () => {
    const reader = localReaderReturning([usageAt(1), usageAt(5), usageAt(200)])
    const r = await reader.instancePresence(ID, 24)
    expect(r.records).toBe(2)
  })

  it('widening the window brings the older records back', async () => {
    const reader = localReaderReturning([usageAt(1), usageAt(5), usageAt(200)])
    expect((await reader.instancePresence(ID, 336)).records).toBe(3)
  })

  it('reports the first and last seen times across the window', async () => {
    const reader = localReaderReturning([usageAt(5), usageAt(1), usageAt(3)])
    const r = await reader.instancePresence(ID, 24)
    expect(new Date(r.firstSeen!).getTime()).toBeLessThan(new Date(r.lastSeen!).getTime())
  })

  it('reports zeroes and null times for an instance with nothing in the window', async () => {
    const reader = localReaderReturning([usageAt(200)])
    expect(await reader.instancePresence(ID, 24)).toEqual({
      records: 0,
      usageRecords: 0,
      firstSeen: null,
      lastSeen: null,
    })
  })

  it('drops a record with an unparseable timestamp rather than counting it', async () => {
    const reader = localReaderReturning([usageAt(1), { ...usageAt(1), tsEvent: 'not-a-date' }])
    expect((await reader.instancePresence(ID, 24)).records).toBe(1)
  })

  it('refuses a non-UUID-shaped instance id', async () => {
    const reader = localReaderReturning([])
    await expect(reader.instancePresence("' or '1'='1", 24)).rejects.toThrow(/UUID-shaped/)
  })
})
