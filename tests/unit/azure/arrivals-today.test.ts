// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { measureArrivalsToday, StoredCountUnavailable, utcDayWindow } from '../../../server/azure/arrivals-today'
import type { SourceCoverage } from '../../../server/azure/dcr-metrics'
import type { StoredUsageArrival } from '../../../server/azure/reader'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const NOW = new Date('2026-11-18T10:30:20.000Z')

const source = (over: Partial<SourceCoverage> = {}): SourceCoverage => ({
  status: 'rows-arrived',
  rowsReceived: 1000,
  rowsDropped: 0,
  transformationErrors: 0,
  windowMinutes: 631,
  ...over,
})
const stored = (records: number): StoredUsageArrival => ({ records, settledUsageRecords: 0, newestSettledUsageAt: null })

describe('utcDayWindow', () => {
  it('is the UTC day of the server clock, in whole minutes rounded up', () => {
    expect(utcDayWindow(NOW)).toEqual({
      day: '2026-11-18',
      from: '2026-11-18T00:00:00.000Z',
      to: '2026-11-18T10:30:20.000Z',
      windowMinutes: 631,
    })
  })

  it('is the UTC day, not a local one, just after UTC midnight', () => {
    const w = utcDayWindow(new Date('2026-11-18T00:00:10.000Z'))
    expect(w.day).toBe('2026-11-18')
    expect(w.windowMinutes).toBe(1)
  })

  it('never exceeds a day', () => {
    expect(utcDayWindow(new Date('2026-11-18T23:59:59.999Z')).windowMinutes).toBe(1440)
  })
})

describe('measureArrivalsToday', () => {
  it('asks both counts over the same window, from the server clock', async () => {
    const readSource = vi.fn().mockResolvedValue(source())
    const readStored = vi.fn().mockResolvedValue(stored(990))
    const res = await measureArrivalsToday({ now: NOW, readSource, readStored })
    expect(readSource).toHaveBeenCalledWith(expect.objectContaining({ windowMinutes: 631 }))
    expect(readStored).toHaveBeenCalledWith(expect.objectContaining({ windowMinutes: 631, storedWindowMinutes: 631 }))
    expect(res).toEqual({
      day: '2026-11-18',
      from: '2026-11-18T00:00:00.000Z',
      to: '2026-11-18T10:30:20.000Z',
      received: 1000,
      dropped: 0,
      stored: 990,
      difference: 10,
      status: 'measured',
      reason: null,
    })
  })

  it('a measured zero stays zero (nothing arrived is a measurement)', async () => {
    const res = await measureArrivalsToday({
      now: NOW,
      readSource: async () => source({ status: 'no-rows', rowsReceived: 0 }),
      readStored: async () => stored(0),
    })
    expect(res).toMatchObject({ received: 0, stored: 0, difference: 0, status: 'measured' })
  })

  it('an unknown source is null with its reason, never 0, and so is the difference', async () => {
    const res = await measureArrivalsToday({
      now: NOW,
      readSource: async () => source({ status: 'unknown', rowsReceived: null, rowsDropped: null, reason: 'forbidden' }),
      readStored: async () => stored(990),
    })
    expect(res).toMatchObject({ received: null, dropped: null, stored: 990, difference: null, status: 'partial' })
    expect(res.reason).toBe("the source: the app may not read the data collection rule's metrics")
  })

  it('a stored count that throws is null with a plain reason, never the SDK text', async () => {
    const res = await measureArrivalsToday({
      now: NOW,
      readSource: async () => source(),
      readStored: async () => {
        throw new Error('secret internal SDK detail')
      },
    })
    expect(res).toMatchObject({ received: 1000, stored: null, difference: null, status: 'partial' })
    expect(res.reason).toBe('storage: the telemetry store could not be read')
    expect(res.reason).not.toContain('secret')
  })

  it('a stored count we refuse says why', async () => {
    const res = await measureArrivalsToday({
      now: NOW,
      readSource: async () => source({ status: 'unknown', rowsReceived: null, reason: 'no-config' }),
      readStored: async () => {
        throw new StoredCountUnavailable('no telemetry reader is configured')
      },
    })
    expect(res).toMatchObject({ received: null, stored: null, difference: null, status: 'unknown' })
    expect(res.reason).toBe('the source: no data collection rule is configured; storage: no telemetry reader is configured')
  })

  it('is bounded: a count that never answers times out to null', async () => {
    const res = await measureArrivalsToday({
      now: NOW,
      readSource: () => new Promise<SourceCoverage>(() => {}),
      readStored: () => new Promise<StoredUsageArrival>(() => {}),
      budgetMs: 20,
    })
    expect(res).toMatchObject({ received: null, stored: null, difference: null, status: 'unknown' })
    expect(res.reason).toBe(
      'the source: the data collection rule did not answer in time; storage: the telemetry store did not answer in time',
    )
  })

  it('a stored count larger than received gives a negative difference, not a clamp', async () => {
    const res = await measureArrivalsToday({ now: NOW, readSource: async () => source(), readStored: async () => stored(1003) })
    expect(res.difference).toBe(-3)
  })
})

const coverageMock = vi.hoisted(() => vi.fn())
const usageArrivalMock = vi.hoisted(() => vi.fn())
vi.mock('../../../server/azure/dcr-metrics', async (orig) => ({
  ...(await orig<typeof import('../../../server/azure/dcr-metrics')>()),
  readSourceCoverage: coverageMock,
}))
vi.mock('../../../server/azure/reader', async (orig) => ({
  ...(await orig<typeof import('../../../server/azure/reader')>()),
  getTelemetryReader: () => ({ usageArrival: usageArrivalMock }),
}))

function fakeEvent(session: Session) {
  const event = { context: {} } as Parameters<typeof injectTestSession>[0]
  injectTestSession(event, session)
  return event
}
const REGION_ID = '9a1e0000-0000-4000-8000-0000000000aa'
const sessionAs = (role: Session['role']): Session =>
  ({ teammateId: 'tm-1', email: 'x@x.test', displayName: 'X', role, regionId: REGION_ID, orgPath: 'x' }) as Session

describe('GET /api/v1/admin/diagnostics/arrivals-today', () => {
  beforeEach(() => {
    coverageMock.mockReset().mockResolvedValue(source({ rowsReceived: 50 }))
    usageArrivalMock.mockReset().mockResolvedValue(stored(48))
  })

  it('refuses a developer (403)', async () => {
    const handler = (await import('../../../server/api/v1/admin/diagnostics/arrivals-today.get')).default
    await expect(handler(fakeEvent(sessionAs('developer')) as never)).rejects.toMatchObject({ statusCode: 403 })
    expect(coverageMock).not.toHaveBeenCalled()
  })

  it('answers an admin, the same gate as the probes', async () => {
    const handler = (await import('../../../server/api/v1/admin/diagnostics/arrivals-today.get')).default
    const res = (await handler(fakeEvent(sessionAs('admin')) as never)) as { received: number; stored: number; difference: number }
    expect(res).toMatchObject({ received: 50, stored: 48, difference: 2 })
    expect(usageArrivalMock).toHaveBeenCalledTimes(1)
  })
})
