import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { servingBuild } from './request-record'
import {
  REQUEST_ERRORS_SHOWN_HOURS,
  REQUEST_TIMES_COMPARED_DAYS,
  REQUEST_TIMES_RANKED_MIN,
  REQUEST_TIMES_ROUTE_HOURS,
  TIME_BANDS,
  percentileMs,
  type BuildSpan,
  type RecentError,
  type RouteFigures,
  type RouteHour,
  type RouteTimes,
} from '../../shared/observability/request-times'

type Db = PostgresJsDatabase<typeof schema>

const HOUR_MS = 3_600_000
const iso = (at: Date | string) => new Date(at).toISOString()
const isPage = (route: string) => route.startsWith('/')

function figures(bands: number[]): RouteFigures {
  return {
    requests: bands.reduce((n, c) => n + c, 0),
    p50Ms: percentileMs(bands, 0.5) ?? 0,
    p95Ms: percentileMs(bands, 0.95) ?? 0,
  }
}

// why(invariant): after a rollback the older build is current again, and the one it replaced is what it is compared with.
async function lastTwoBuilds(db: Db): Promise<BuildSpan[]> {
  const rows = await db.execute<{ build: string; first: Date; last: Date }>(sql`
    SELECT build, MIN(hour) AS first, MAX(hour) AS last FROM request_time_hour
     GROUP BY build ORDER BY build = ${servingBuild() ?? ''} DESC, MAX(hour) DESC, MIN(hour) DESC LIMIT 2`)
  return [...rows].map((r) => ({ build: r.build, firstHour: iso(r.first), lastHour: iso(r.last) }))
}

async function buildRoutes(db: Db, span: BuildSpan): Promise<Map<string, RouteFigures>> {
  const from = new Date(Date.parse(span.lastHour) - REQUEST_TIMES_COMPARED_DAYS * 24 * HOUR_MS).toISOString()
  // why(perf): most bands of a row are empty, so only the others are grouped and sent.
  const rows = await db.execute<{ route: string; band: number; n: number }>(sql`
    SELECT t.route, (u.i - 1)::int AS band, SUM(u.n)::int AS n
      FROM request_time_hour t CROSS JOIN LATERAL unnest(t.bands) WITH ORDINALITY u(n, i)
     WHERE t.build = ${span.build} AND t.hour > ${from}::timestamptz AND u.n > 0
     GROUP BY t.route, u.i`)
  const byRoute = new Map<string, number[]>()
  for (const r of rows) {
    const bands = byRoute.get(r.route) ?? Array.from({ length: TIME_BANDS }, () => 0)
    bands[Number(r.band)] = Number(r.n)
    byRoute.set(r.route, bands)
  }
  return new Map([...byRoute].map(([route, bands]) => [route, figures(bands)]))
}

export async function readRequestTimes(
  db: Db,
  now: Date,
): Promise<{ current: BuildSpan | null; previous: BuildSpan | null; routes: RouteTimes[]; recentErrors: RecentError[] }> {
  const [current = null, previous = null] = await lastTwoBuilds(db)
  const nowBy = current ? await buildRoutes(db, current) : new Map<string, RouteFigures>()
  const beforeBy = previous ? await buildRoutes(db, previous) : new Map<string, RouteFigures>()

  const since = new Date(now.getTime() - REQUEST_ERRORS_SHOWN_HOURS * HOUR_MS).toISOString()
  // why(invariant): failures are counted by the hour, so the hour that began before the window is left out whole; the list then never holds more than the hours it names.
  const failed = await db.execute<{ route: string; error_class: string; errors: string; last_at: Date }>(sql`
    SELECT route, error_class, SUM(errors)::text AS errors, MAX(last_at) AS last_at FROM request_error_hour
     WHERE hour > ${since}::timestamptz GROUP BY route, error_class ORDER BY MAX(last_at) DESC`)
  const recentErrors = [...failed].map((r) => ({ route: r.route, errorClass: r.error_class, errors: Number(r.errors), lastAt: iso(r.last_at) }))
  const errorsBy = new Map<string, number>()
  for (const e of recentErrors) errorsBy.set(e.route, (errorsBy.get(e.route) ?? 0) + e.errors)

  const names = new Set([...nowBy.keys(), ...beforeBy.keys(), ...errorsBy.keys()])
  const routes = [...names].map((route) => ({
    route,
    page: isPage(route),
    current: nowBy.get(route) ?? null,
    previous: beforeBy.get(route) ?? null,
    errors: errorsBy.get(route) ?? 0,
  }))
  // why(invariant): a route few people asked for is listed after the ranked ones, or one slow request at night would top the list.
  const ranked = (r: RouteTimes) => ((r.current?.requests ?? 0) >= REQUEST_TIMES_RANKED_MIN ? 1 : 0)
  routes.sort((a, b) => ranked(b) - ranked(a) || (b.current?.p95Ms ?? -1) - (a.current?.p95Ms ?? -1) || a.route.localeCompare(b.route))
  return { current, previous, routes, recentErrors }
}

export async function readRouteHours(db: Db, route: string, now: Date): Promise<RouteHour[]> {
  const since = new Date(now.getTime() - REQUEST_TIMES_ROUTE_HOURS * HOUR_MS).toISOString()
  const rows = await db.execute<{ hour: Date; build: string; bands: number[] }>(sql`
    SELECT hour, build, bands FROM request_time_hour
     WHERE route = ${route} AND hour > ${since}::timestamptz ORDER BY hour DESC, build`)
  const jobs = await db.execute<{ hour: Date; worker: string; minutes: string }>(sql`
    SELECT h.hour, w.worker_name AS worker,
           ROUND(SUM(EXTRACT(epoch FROM LEAST(w.ended, h.hour + interval '1 hour') - GREATEST(w.started_at, h.hour))) / 60, 1)::text AS minutes
      FROM (SELECT worker_name, started_at, COALESCE(finished_at, ${now.toISOString()}::timestamptz) AS ended FROM worker_run
             WHERE started_at > ${since}::timestamptz - interval '1 day') w
     CROSS JOIN LATERAL generate_series(date_trunc('hour', w.started_at, 'UTC'), date_trunc('hour', w.ended, 'UTC'), interval '1 hour') h(hour)
     WHERE h.hour > ${since}::timestamptz
     GROUP BY h.hour, w.worker_name
    HAVING SUM(EXTRACT(epoch FROM LEAST(w.ended, h.hour + interval '1 hour') - GREATEST(w.started_at, h.hour))) >= 60
     ORDER BY 3 DESC`)
  const jobsBy = new Map<string, { worker: string; minutes: number }[]>()
  for (const j of jobs) {
    const hour = iso(j.hour)
    const held = jobsBy.get(hour) ?? []
    held.push({ worker: j.worker, minutes: Number(j.minutes) })
    jobsBy.set(hour, held)
  }
  for (const held of jobsBy.values()) held.sort((a, b) => b.minutes - a.minutes)
  return [...rows].map((r) => ({ hour: iso(r.hour), build: r.build, ...figures(r.bands.map(Number)), jobs: jobsBy.get(iso(r.hour)) ?? [] }))
}
