// why(perf): times are kept as counts per band, so hours, servers and builds add up exactly; a band is 1.1 times the one before, so a percentile read from them is within a twentieth of the true one, from 5 ms to the 4 minutes after which the platform gives up on a request.
const FIRST_BAND_MS = 5
const BAND_RATIO = 1.1

export const TIME_BANDS = 115

export function bandOf(ms: number): number {
  if (!(ms > FIRST_BAND_MS)) return 0
  return Math.min(TIME_BANDS - 1, Math.ceil(Math.log(ms / FIRST_BAND_MS) / Math.log(BAND_RATIO)))
}

const bandTop = (band: number) => FIRST_BAND_MS * BAND_RATIO ** band

export function percentileMs(bands: readonly number[], share: number): number | null {
  const total = bands.reduce((n, c) => n + c, 0)
  if (total === 0) return null
  const rank = Math.max(1, Math.ceil(total * share))
  let seen = 0
  for (let band = 0; band < bands.length; band++) {
    seen += bands[band]!
    if (seen >= rank) return Math.round(band === 0 ? FIRST_BAND_MS : Math.sqrt(bandTop(band - 1) * bandTop(band)))
  }
  return null
}

// why(invariant): the same true time can land in either of two neighbouring bands, so only a move of more than one band is a change.
export const isClearChange = (ms: number, beforeMs: number) => Math.abs(Math.log(ms / beforeMs)) > 1.5 * Math.log(BAND_RATIO)

export const REQUEST_TIMES_RANKED_MIN = 20
export const REQUEST_TIMES_KEPT_DAYS = 28
export const REQUEST_TIMES_COMPARED_DAYS = 7
export const REQUEST_ERRORS_SHOWN_HOURS = 24
export const REQUEST_TIMES_ROUTE_HOURS = 72

export interface BuildSpan {
  build: string
  firstHour: string
  lastHour: string
}

export interface RouteFigures {
  requests: number
  p50Ms: number
  p95Ms: number
}

export interface RouteTimes {
  route: string
  page: boolean
  current: RouteFigures | null
  previous: RouteFigures | null
  errors: number
}

export interface RecentError {
  route: string
  errorClass: string
  errors: number
  lastAt: string
}

export interface RouteHour extends RouteFigures {
  hour: string
  build: string
  jobs: { worker: string; minutes: number }[]
}

export interface RequestTimesResponse {
  generatedAt: string
  recording: boolean
  current: BuildSpan | null
  previous: BuildSpan | null
  routes: RouteTimes[]
  recentErrors: RecentError[]
}

export interface RouteHoursResponse {
  generatedAt: string
  route: string
  hours: RouteHour[]
}

// why(invariant): two deploys can carry the same version number, so the build is always named beside it.
export function buildLabel(build: string): string {
  const [version, id] = build.split('+')
  return id ? `${version} (${id})` : version!
}
