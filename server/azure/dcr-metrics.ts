// why(provider): RowsReceived_Count comes from the Azure Monitor metrics API on the DCR, so it survives a Log Analytics query outage.
const DCR_METRIC_NAMESPACE = 'Microsoft.Insights/dataCollectionRules'
export const ROWS_RECEIVED_METRIC = 'RowsReceived_Count'
export const ROWS_DROPPED_METRIC = 'RowsDropped_Count'
export const TRANSFORMATION_ERRORS_METRIC = 'TransformationErrors_Count'

const PROBE_METRICS = [ROWS_RECEIVED_METRIC, ROWS_DROPPED_METRIC, TRANSFORMATION_ERRORS_METRIC] as const

export const SOURCE_COVERAGE_WINDOW_MINUTES = 15
const PROBE_TIMEOUT_MS = 10_000

export type SourceCoverageStatus = 'rows-arrived' | 'no-usage-waiting' | 'no-rows' | 'unknown'

export const USAGE_SETTLE_MINUTES = 5

export const USAGE_ARRIVAL_STORED_MARGIN_MINUTES = 5

export function storedWindowMinutesAfter(elapsedMs: number): number {
  const passed = Math.ceil(Math.max(0, elapsedMs) / 60_000)
  return SOURCE_COVERAGE_WINDOW_MINUTES + Math.min(USAGE_ARRIVAL_STORED_MARGIN_MINUTES, Math.max(1, passed))
}

export const USAGE_ARRIVAL_MIN_STORED_SHARE = 0.9

export const USAGE_ARRIVAL_TIMEOUT_MS = 10_000
export const USAGE_ARRIVAL_RESERVE_MS = 10_000
export const USAGE_ARRIVAL_MIN_TIMEOUT_MS = 2_000

export interface UsageArrival {
  records: number
  settledUsageRecords: number
  newestSettledUsageAt: string | null
}

export type SourceCoverageUnknownReason =
  | 'no-config'
  | 'forbidden'
  | 'no-metric'
  | 'probe-timeout'
  | 'probe-threw'

export interface SourceCoverage {
  status: SourceCoverageStatus
  rowsReceived: number | null
  rowsDropped: number | null
  transformationErrors: number | null
  windowMinutes: number
  reason?: SourceCoverageUnknownReason
  usageArrival?: UsageArrival | null
}

export function refineCoverageWithUsage(coverage: SourceCoverage, arrival: UsageArrival | null): SourceCoverage {
  if (coverage.status !== 'rows-arrived') return coverage
  if (arrival === null) return { ...coverage, usageArrival: null }
  const pipelineClean = coverage.rowsDropped === 0 && coverage.transformationErrors === 0
  const accountedFor =
    coverage.rowsReceived !== null &&
    arrival.records > 0 &&
    arrival.records >= coverage.rowsReceived * USAGE_ARRIVAL_MIN_STORED_SHARE
  const nothingWaiting = pipelineClean && accountedFor && arrival.settledUsageRecords === 0
  return { ...coverage, status: nothingWaiting ? 'no-usage-waiting' : 'rows-arrived', usageArrival: arrival }
}

export async function withUsageArrival(
  coverage: SourceCoverage | null,
  rowsWritten: number,
  readArrival: (() => Promise<UsageArrival>) | undefined,
): Promise<SourceCoverage | null> {
  if (!coverage || coverage.status !== 'rows-arrived' || rowsWritten > 0 || !readArrival) return coverage
  try {
    return refineCoverageWithUsage(coverage, await readArrival())
  } catch {
    return refineCoverageWithUsage(coverage, null)
  }
}

interface RawMetricDataPoint {
  total?: number | null
}
interface RawMetric {
  name: string
  errorCode?: string
  timeseries?: Array<{ data?: RawMetricDataPoint[] }>
}
export interface RawMetricsResult {
  metrics: RawMetric[]
}

export type MetricsQueryFn = (
  resourceId: string,
  metricNames: readonly string[],
  opts: { granularity: string; timespanMs: number; timeoutMs: number },
) => Promise<RawMetricsResult>

// why(provider): an absent or faulted (non-Success errorCode) metric returns null, not 0, so a per-metric fault cannot silence a page.
export function sumMetricTotal(result: RawMetricsResult, metricName: string): number | null {
  const metric = result.metrics.find((m) => m.name === metricName)
  if (!metric) return null
  if (metric.errorCode !== undefined && metric.errorCode !== 'Success') return null
  let sum = 0
  for (const series of metric.timeseries ?? []) {
    for (const point of series.data ?? []) {
      if (typeof point.total === 'number' && Number.isFinite(point.total)) sum += point.total
    }
  }
  return sum
}

export function verdictFromMetrics(result: RawMetricsResult, windowMinutes: number): SourceCoverage {
  const rowsReceived = sumMetricTotal(result, ROWS_RECEIVED_METRIC)
  const rowsDropped = sumMetricTotal(result, ROWS_DROPPED_METRIC)
  const transformationErrors = sumMetricTotal(result, TRANSFORMATION_ERRORS_METRIC)
  if (rowsReceived === null) {
    return {
      status: 'unknown',
      rowsReceived: null,
      rowsDropped: null,
      transformationErrors: null,
      windowMinutes,
      reason: 'no-metric',
    }
  }
  return {
    status: rowsReceived > 0 ? 'rows-arrived' : 'no-rows',
    rowsReceived,
    rowsDropped,
    transformationErrors,
    windowMinutes,
  }
}

function unknown(
  reason: SourceCoverageUnknownReason,
  windowMinutes = SOURCE_COVERAGE_WINDOW_MINUTES,
): SourceCoverage {
  return {
    status: 'unknown',
    rowsReceived: null,
    rowsDropped: null,
    transformationErrors: null,
    windowMinutes,
    reason,
  }
}

function defaultMetricsQuery(miClientId: string | undefined): MetricsQueryFn {
  return async (resourceId, metricNames, opts) => {
    const { MetricsQueryClient } = await import('@azure/monitor-query')
    const { DefaultAzureCredential } = await import('@azure/identity')
    const credential = new DefaultAzureCredential(
      miClientId ? { managedIdentityClientId: miClientId } : {},
    )
    const client = new MetricsQueryClient(credential)
    const result = await client.queryResource(resourceId, [...metricNames], {
      granularity: 'PT1M',
      timespan: { duration: `PT${Math.round(opts.timespanMs / 60_000)}M` },
      aggregations: ['Total'],
      metricNamespace: DCR_METRIC_NAMESPACE,
      abortSignal: AbortSignal.timeout(opts.timeoutMs),
    })
    return { metrics: result.metrics as RawMetric[] }
  }
}

function isForbidden(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { statusCode?: number; status?: number }
  return e.statusCode === 403 || e.status === 403
}

function isTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: string }).name
  return name === 'TimeoutError' || name === 'AbortError'
}

export interface ReadSourceCoverageOpts {
  dcrResourceId?: string
  miClientId?: string
  query?: MetricsQueryFn
  windowMinutes?: number
  timeoutMs?: number
}

export async function readSourceCoverage(opts: ReadSourceCoverageOpts): Promise<SourceCoverage> {
  const windowMinutes = opts.windowMinutes ?? SOURCE_COVERAGE_WINDOW_MINUTES
  const dcrResourceId = opts.dcrResourceId?.trim()
  if (!dcrResourceId) return unknown('no-config', windowMinutes)

  const query = opts.query ?? defaultMetricsQuery(opts.miClientId)
  try {
    const result = await query(dcrResourceId, PROBE_METRICS, {
      granularity: 'PT1M',
      timespanMs: windowMinutes * 60_000,
      timeoutMs: opts.timeoutMs ?? PROBE_TIMEOUT_MS,
    })
    return verdictFromMetrics(result, windowMinutes)
  } catch (err) {
    if (isForbidden(err)) return unknown('forbidden', windowMinutes)
    return unknown(isTimeout(err) ? 'probe-timeout' : 'probe-threw', windowMinutes)
  }
}
