// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  API_REQUEST_ROW_KQL,
  CLAUDE_TOKEN_ATTRIBUTES,
  GENAI_TOKEN_UNIT_MAP,
  buildSessionUsageKql,
  buildUsageArrivalKql,
  parseUsageArrivalRow,
  possibleUsageRowKql,
  USAGE_ARRIVAL_KQL_PROJECTION,
} from '../../../server/azure/reader'
import {
  refineCoverageWithUsage,
  withUsageArrival,
  SOURCE_COVERAGE_WINDOW_MINUTES,
  USAGE_ARRIVAL_MIN_STORED_SHARE,
  USAGE_ARRIVAL_STORED_MARGIN_MINUTES,
  USAGE_SETTLE_MINUTES,
  storedWindowMinutesAfter,
  type SourceCoverage,
} from '../../../server/azure/dcr-metrics'
import { DISPATCH_TIMEOUT_MS } from '../../../shared/workers/dispatch-budget'

afterEach(() => {
  vi.unstubAllEnvs()
})

const WINDOWS = { windowMinutes: 15, settleMinutes: 5, storedWindowMinutes: 20 }
const DEVICE = '11111111-1111-4111-8111-111111111111'

const quietArrival = (records: number) => ({ records, settledUsageRecords: 0, newestSettledUsageAt: null })

const arrived: SourceCoverage = {
  status: 'rows-arrived',
  rowsReceived: 140,
  rowsDropped: 0,
  transformationErrors: 0,
  windowMinutes: 15,
}

describe('buildUsageArrivalKql', () => {
  it('counts the table the reader reads, by the time rows became readable', () => {
    const kql = buildUsageArrivalKql(WINDOWS)
    expect(kql.trimStart().startsWith('OTelLogs')).toBe(true)
    expect(kql).toContain('ingestion_time()')
    expect(kql).not.toContain('TimeGenerated')
  })

  it('has no device filter and no watermark: it does not depend on what the reader selects or where its cursor is', () => {
    const kql = buildUsageArrivalKql(WINDOWS)
    expect(kql).not.toContain('tokenscope.instance_id')
    expect(kql).not.toContain('datetime(')
  })

  it('counts every stored row over the WIDER window, with no event filter', () => {
    const kql = buildUsageArrivalKql(WINDOWS)
    expect(kql).toContain('| where _ingested > ago(20m)')
    expect(kql).toContain('Records = count()')
  })

  it('counts possible usage once it has been readable for the settle time, over the SAME window as the stored rows', () => {
    const kql = buildUsageArrivalKql(WINDOWS)
    expect(kql).toContain(`| extend _settledUsage = _ingested <= ago(5m) and (${possibleUsageRowKql()})`)
    expect(kql).toContain('SettledUsageRecords = countif(_settledUsage)')
    expect(kql).not.toContain('ago(15m)')
  })

  it('reports when the newest waiting usage became readable', () => {
    expect(buildUsageArrivalKql(WINDOWS)).toContain('NewestSettledUsageAt = maxif(_ingested, _settledUsage)')
  })

  it('clamps its bounds: settle <= window <= stored window', () => {
    const kql = buildUsageArrivalKql({ windowMinutes: 15, settleMinutes: 60, storedWindowMinutes: 3 })
    expect(kql).toContain('| where _ingested > ago(15m)')
    expect(kql).toContain('_settledUsage = _ingested <= ago(15m)')
  })

  it('projects exactly the columns the positional fallback names, in order', () => {
    const kql = buildUsageArrivalKql(WINDOWS)
    const positions = USAGE_ARRIVAL_KQL_PROJECTION.map((c) => kql.indexOf(`${c} =`))
    expect(positions.every((p) => p >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

})

describe('storedWindowMinutesAfter — the window the stored rows are counted over', () => {
  it('is the probe window plus the minutes since the tick began, and no more', () => {
    expect(storedWindowMinutesAfter(20_000)).toBe(SOURCE_COVERAGE_WINDOW_MINUTES + 1)
    expect(storedWindowMinutesAfter(61_000)).toBe(SOURCE_COVERAGE_WINDOW_MINUTES + 2)
    expect(storedWindowMinutesAfter(185_000)).toBe(SOURCE_COVERAGE_WINDOW_MINUTES + 4)
  })

  it('always contains the probe window, however late in the tick the count runs', () => {
    for (const elapsedMs of [0, 1, 59_999, 60_000, 120_001, DISPATCH_TIMEOUT_MS]) {
      expect(storedWindowMinutesAfter(elapsedMs) * 60_000).toBeGreaterThanOrEqual(
        SOURCE_COVERAGE_WINDOW_MINUTES * 60_000 + elapsedMs,
      )
    }
    expect(USAGE_ARRIVAL_STORED_MARGIN_MINUTES * 60_000).toBeGreaterThan(DISPATCH_TIMEOUT_MS)
  })

  it('never shrinks below the probe window plus a minute, even on a clock set back', () => {
    expect(storedWindowMinutesAfter(0)).toBe(SOURCE_COVERAGE_WINDOW_MINUTES + 1)
    expect(storedWindowMinutesAfter(-5_000)).toBe(SOURCE_COVERAGE_WINDOW_MINUTES + 1)
  })
})

describe('possibleUsageRowKql — what counts as usage that might be waiting', () => {
  it('includes every row the reader itself selects', () => {
    expect(possibleUsageRowKql()).toContain(`(${API_REQUEST_ROW_KQL})`)
    expect(buildSessionUsageKql(DEVICE)).toContain(`| where ${API_REQUEST_ROW_KQL}`)
  })

  it('counts a row that carries a token count above zero WHATEVER its event is called (a renamed usage event stays loud)', () => {
    for (const attr of CLAUDE_TOKEN_ATTRIBUTES) {
      expect(possibleUsageRowKql()).toContain(`tolong(Attributes['${attr}']) > 0`)
    }
    expect(possibleUsageRowKql()).not.toContain('isnotnull')
  })

  it('the token attributes are the ones the reader reads usage from', () => {
    const sessionKql = buildSessionUsageKql(DEVICE)
    for (const attr of CLAUDE_TOKEN_ATTRIBUTES) expect(sessionKql).toContain(`tolong(Attributes['${attr}'])`)
    expect(sessionKql.match(/tolong\(Attributes\['[a-z_]+_tokens'\]\)/g)).toHaveLength(CLAUDE_TOKEN_ATTRIBUTES.length)
  })

  it('counts native Copilot rows only while the reader is switched on to read them', () => {
    expect(possibleUsageRowKql()).not.toContain('gen_ai')
    vi.stubEnv('NUXT_COPILOT_NATIVE_OTEL', 'true')
    const kql = possibleUsageRowKql()
    expect(kql).toContain("tostring(Attributes['gen_ai.operation.name']) == 'chat'")
    for (const { attr } of GENAI_TOKEN_UNIT_MAP) expect(kql).toContain(`tolong(Attributes['${attr}']) > 0`)
  })
})

describe('parseUsageArrivalRow — strict, because a zero quiets an alert', () => {
  const AT = '2026-11-16T03:01:00.000Z'

  it('reads the single summarised row by column name', () => {
    expect(parseUsageArrivalRow(['SettledUsageRecords', 'NewestSettledUsageAt', 'Records'], [[3, new Date(AT), 140]])).toEqual({
      records: 140,
      settledUsageRecords: 3,
      newestSettledUsageAt: AT,
    })
  })

  it('reads a row of zeroes as zeroes (nothing arrived), and numeric strings as numbers', () => {
    expect(parseUsageArrivalRow([...USAGE_ARRIVAL_KQL_PROJECTION], [[0, 0, null]])).toEqual({
      records: 0,
      settledUsageRecords: 0,
      newestSettledUsageAt: null,
    })
    expect(parseUsageArrivalRow([...USAGE_ARRIVAL_KQL_PROJECTION], [['140', '2', AT]])).toEqual({
      records: 140,
      settledUsageRecords: 2,
      newestSettledUsageAt: AT,
    })
  })

  it('with no usage waiting there is no time, whatever the column holds', () => {
    expect(parseUsageArrivalRow([...USAGE_ARRIVAL_KQL_PROJECTION], [[140, 0, null]]).newestSettledUsageAt).toBeNull()
  })

  it.each([
    ['no row', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], []],
    ['two rows', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[1, 0, null], [2, 0, null]]],
    ['the usage column missing', ['Records', 'NewestSettledUsageAt'], [[140, null]]],
    ['the usage column renamed', ['Records', 'UsageRecords', 'NewestSettledUsageAt'], [[140, 0, null]]],
    ['a null usage count', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[140, null, null]]],
    ['an empty usage count', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[140, '', null]]],
    ['a non-numeric usage count', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[140, 'n/a', null]]],
    ['a negative count', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[140, -1, null]]],
    ['a row shorter than its columns', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[140]]],
    ['the time column missing', ['Records', 'SettledUsageRecords'], [[140, 2]]],
    ['usage waiting with no time', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[140, 2, null]]],
    ['usage waiting with an unreadable time', ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'], [[140, 2, 'soon']]],
  ])('THROWS on %s rather than reading a zero', (_what, names, rows) => {
    expect(() => parseUsageArrivalRow(names as string[], rows as unknown[][])).toThrow(/usage-arrival result/)
  })
})

describe('refineCoverageWithUsage — what a run that wrote nothing concludes', () => {
  it('rows arrived, they are all stored, no loss recorded, none is possible usage: nothing is waiting', () => {
    const refined = refineCoverageWithUsage(arrived, quietArrival(152))
    expect(refined.status).toBe('no-usage-waiting')
    expect(refined.rowsReceived).toBe(140)
    expect(refined.usageArrival).toEqual(quietArrival(152))
  })

  it('possible usage is stored and unwritten: still rows-arrived (the reader has not landed it)', () => {
    const waiting = { records: 152, settledUsageRecords: 2, newestSettledUsageAt: '2026-11-16T03:01:00.000Z' }
    const refined = refineCoverageWithUsage(arrived, waiting)
    expect(refined.status).toBe('rows-arrived')
    expect(refined.usageArrival).toEqual(waiting)
  })

  it('NOTHING is stored although rows reached the source: still rows-arrived', () => {
    expect(refineCoverageWithUsage(arrived, quietArrival(0)).status).toBe('rows-arrived')
  })

  it('storage holds far fewer rows than the source received (rows lost on the way): still rows-arrived', () => {
    expect(refineCoverageWithUsage(arrived, quietArrival(1)).status).toBe('rows-arrived')
    expect(refineCoverageWithUsage(arrived, quietArrival(125)).status).toBe('rows-arrived')
  })

  it('tolerates the small mismatch of two counts taken minutes apart, and no more', () => {
    const edge = Math.ceil(140 * USAGE_ARRIVAL_MIN_STORED_SHARE)
    expect(refineCoverageWithUsage(arrived, quietArrival(edge)).status).toBe('no-usage-waiting')
    expect(refineCoverageWithUsage(arrived, quietArrival(edge - 1)).status).toBe('rows-arrived')
  })

  it('the pipeline recorded a dropped row or a transformation error: still rows-arrived', () => {
    const quiet = quietArrival(152)
    expect(refineCoverageWithUsage({ ...arrived, rowsDropped: 1 }, quiet).status).toBe('rows-arrived')
    expect(refineCoverageWithUsage({ ...arrived, transformationErrors: 3 }, quiet).status).toBe('rows-arrived')
  })

  it('a loss counter that could not be read is not a zero: still rows-arrived', () => {
    const quiet = quietArrival(152)
    expect(refineCoverageWithUsage({ ...arrived, rowsDropped: null }, quiet).status).toBe('rows-arrived')
    expect(refineCoverageWithUsage({ ...arrived, transformationErrors: null }, quiet).status).toBe('rows-arrived')
  })

  it('storage could not be asked: still rows-arrived, and the run says it could not tell', () => {
    const refined = refineCoverageWithUsage(arrived, null)
    expect(refined.status).toBe('rows-arrived')
    expect(refined.usageArrival).toBeNull()
  })

  it('never touches a verdict that is not rows-arrived', () => {
    const empty: SourceCoverage = { ...arrived, status: 'no-rows', rowsReceived: 0 }
    const unknown: SourceCoverage = { ...arrived, status: 'unknown', rowsReceived: null, reason: 'forbidden' }
    expect(refineCoverageWithUsage(empty, quietArrival(9))).toBe(empty)
    expect(refineCoverageWithUsage(unknown, quietArrival(9))).toBe(unknown)
  })
})

describe('withUsageArrival — when the question is asked', () => {
  const quiet = async () => quietArrival(152)

  it('asks only for a run that wrote NOTHING while rows arrived', async () => {
    const read = vi.fn(quiet)
    expect((await withUsageArrival(arrived, 0, read))!.status).toBe('no-usage-waiting')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('does not ask for a run that wrote rows: it is not in a zero-write streak', async () => {
    const read = vi.fn(quiet)
    expect(await withUsageArrival(arrived, 7, read)).toBe(arrived)
    expect(read).not.toHaveBeenCalled()
  })

  it('does not ask when nothing arrived, when the probe could not measure, or when there is no verdict', async () => {
    const read = vi.fn(quiet)
    const empty: SourceCoverage = { ...arrived, status: 'no-rows', rowsReceived: 0 }
    const unknown: SourceCoverage = { ...arrived, status: 'unknown', rowsReceived: null, reason: 'probe-timeout' }
    expect(await withUsageArrival(empty, 0, read)).toBe(empty)
    expect(await withUsageArrival(unknown, 0, read)).toBe(unknown)
    expect(await withUsageArrival(null, 0, read)).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('a count that THROWS leaves rows-arrived standing: it fails toward paging, never toward quiet', async () => {
    const refined = await withUsageArrival(arrived, 0, async () => {
      throw new Error('usage-arrival result has no SettledUsageRecords column')
    })
    expect(refined!.status).toBe('rows-arrived')
    expect(refined!.usageArrival).toBeNull()
  })

  it('with no way to count (no budget left in the tick) the verdict is untouched', async () => {
    expect(await withUsageArrival(arrived, 0, undefined)).toBe(arrived)
  })

  it('the settle time is longer than the budget a reader run is held to', () => {
    expect(USAGE_SETTLE_MINUTES * 60_000).toBeGreaterThan(DISPATCH_TIMEOUT_MS)
  })
})
