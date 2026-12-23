// why(security): what is kept is a route pattern, a band count and an error's class name. A path, a query, a message or a person never reaches this file's rows.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { H3Event } from 'h3'
import type * as schema from '../../drizzle/schema'
import { isDocumentRequest } from './document-timing'
import { REQUEST_TIMES_KEPT_DAYS, TIME_BANDS, bandOf } from '../../shared/observability/request-times'

export interface ServedRequest {
  route: string
  ms: number
  status: number
  error?: unknown
}

interface HourCell {
  hour: number
  route: string
  bands: number[]
}

interface ErrorCell {
  hour: number
  route: string
  errorClass: string
  errors: number
  lastAt: number
}

const HOUR_MS = 3_600_000
// why(perf): while the database is away the counts wait here, so their number is bounded; past it new routes and hours are left out.
const MAX_CELLS = 5_000
const CLASS_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/

let times = new Map<string, HourCell>()
let failures = new Map<string, ErrorCell>()
let ownBuild: string | null = null

// why(invariant): the build answering is the current one. Read from the rows alone, two deploys within one hour cannot be told apart.
export const setServingBuild = (build: string | null) => {
  ownBuild = build
}
export const servingBuild = () => ownBuild

const pagePattern = (path: string) =>
  path
    .replace(/:([A-Za-z0-9_]+)\([^)]*\)[*+?]*/g, '[$1]')
    .replace(/:([A-Za-z0-9_]+)[*+?]*/g, '[$1]')

export function routeName(method: string, matched: string | undefined, page: string | undefined): string | null {
  if (page) return pagePattern(page)
  return matched?.startsWith('/api/') ? patternOf(method, matched) : null
}

const patternOf = (method: string, matched: string) => `${method} ${matched.replace(/:([A-Za-z0-9_]+)/g, '[$1]')}`

// why(invariant): every failure is counted: a sign-in or MCP route is named though its times are not kept, and one before the router ran, or on the page renderer's catch-all, has no route to name.
export const failedRouteName = (method: string, matched: string | undefined) =>
  matched && matched !== '/**' ? patternOf(method, matched) : `${method} (no route)`

// why(invariant): the innermost name says most, except a plain Error, which a lost database connection is: then the name around it says more.
export function errorClassOf(error: unknown, status: number): string {
  let found: string | null = null
  let at = error
  for (let depth = 0; depth < 5 && at instanceof Error; depth++) {
    const name = at.name === 'Error' ? at.constructor.name : at.name
    if (CLASS_NAME.test(name) && name !== 'H3Error' && name !== 'NuxtError' && (name !== 'Error' || found === null)) found = name
    at = at.cause
  }
  return found ?? `HTTP ${status}`
}

// why(invariant): keeping a time never breaks or delays an answer; a failure here only leaves this request out.
export function keepServed(event: H3Event, ms: number, failure: { error: unknown } | null): void {
  try {
    const thrown = failure ? Number((failure.error as { statusCode?: unknown } | null)?.statusCode) || 500 : null
    const status = thrown ?? event.node.res.statusCode
    const matched = event.context.matchedRoute?.path
    const page = isDocumentRequest(event.method, event.path) ? (event.context as { pagePattern?: string }).pagePattern : undefined
    const route = routeName(event.method, matched, page) ?? (status >= 500 ? failedRouteName(event.method, matched) : null)
    if (route !== null) recordServed({ route, ms, status, error: failure?.error })
  } catch {
    // why(invariant): see above; there is nothing to undo
  }
}

export function recordServed(served: ServedRequest, now: number = Date.now()): void {
  const { route, ms, status } = served
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS
  if (status >= 500) {
    const errorClass = errorClassOf(served.error, status)
    addFailure({ hour, route, errorClass, errors: 1, lastAt: now })
    return
  }
  // why(invariant): only an answer counts as a time: a refusal or a redirect ends early and would make a route look faster.
  if (status >= 300 && status !== 304) return
  const held = times.get(timesKey(hour, route))
  if (held) {
    held.bands[bandOf(ms)]! += 1
    return
  }
  const bands = Array.from({ length: TIME_BANDS }, () => 0)
  bands[bandOf(ms)] = 1
  addTimes({ hour, route, bands })
}

const timesKey = (hour: number, route: string) => `${hour} ${route}`

function addTimes(cell: HourCell): void {
  const key = timesKey(cell.hour, cell.route)
  const held = times.get(key)
  if (held) held.bands = held.bands.map((n, i) => n + cell.bands[i]!)
  else if (times.size < MAX_CELLS) times.set(key, cell)
}

function addFailure(cell: ErrorCell): void {
  const key = `${cell.hour} ${cell.route} ${cell.errorClass}`
  const held = failures.get(key)
  if (held) {
    held.errors += cell.errors
    held.lastAt = Math.max(held.lastAt, cell.lastAt)
  } else if (failures.size < MAX_CELLS) failures.set(key, cell)
}

export function resetRequestRecord(): void {
  times = new Map()
  failures = new Map()
}

const byKey = (a: [string, unknown], b: [string, unknown]) => (a[0] < b[0] ? -1 : 1)

// why(invariant): counts leave memory before the write and come back if it fails, so a request served meanwhile is neither lost nor counted twice (only a connection that breaks during the commit itself can count a minute twice); rows go in key order, so two servers writing the same hour cannot wait on each other.
export async function saveRequestRecord(db: PostgresJsDatabase<typeof schema>, build: string): Promise<number> {
  const heldTimes = [...times].sort(byKey).map(([, cell]) => cell)
  const heldFailures = [...failures].sort(byKey).map(([, cell]) => cell)
  if (heldTimes.length === 0 && heldFailures.length === 0) return 0
  resetRequestRecord()
  try {
    await db.transaction(async (tx) => {
      // why(perf): a stalled database must not keep a connection that people's requests need; the counts wait for the next minute instead.
      await tx.execute(sql`SET LOCAL statement_timeout = '10s'`)
      if (heldTimes.length > 0) {
        await tx.execute(sql`
          INSERT INTO request_time_hour AS t (hour, build, route, bands)
          SELECT to_timestamp(r.hour / 1000), ${build}, r.route,
                 ARRAY(SELECT b.n::int FROM jsonb_array_elements_text(r.bands) WITH ORDINALITY b(n, i) ORDER BY b.i)
            FROM jsonb_to_recordset(${JSON.stringify(heldTimes)}::text::jsonb) AS r(hour bigint, route text, bands jsonb)
          ON CONFLICT (hour, build, route) DO UPDATE
            SET bands = ARRAY(SELECT COALESCE(u.a, 0) + COALESCE(u.b, 0)
                                FROM unnest(t.bands, EXCLUDED.bands) WITH ORDINALITY u(a, b, i) ORDER BY u.i)`)
      }
      if (heldFailures.length > 0) {
        await tx.execute(sql`
          INSERT INTO request_error_hour AS t (hour, build, route, error_class, errors, last_at)
          SELECT to_timestamp(r.hour / 1000), ${build}, r.route, r."errorClass", r.errors, to_timestamp(r."lastAt" / 1000.0)
            FROM jsonb_to_recordset(${JSON.stringify(heldFailures)}::text::jsonb)
                 AS r(hour bigint, route text, "errorClass" text, errors int, "lastAt" bigint)
          ON CONFLICT (hour, build, route, error_class) DO UPDATE
            SET errors = t.errors + EXCLUDED.errors, last_at = GREATEST(t.last_at, EXCLUDED.last_at)`)
      }
    })
  } catch (err) {
    heldTimes.forEach(addTimes)
    heldFailures.forEach(addFailure)
    throw err
  }
  return heldTimes.length + heldFailures.length
}

export async function dropOldRequestRecord(db: PostgresJsDatabase<typeof schema>): Promise<void> {
  const oldest = new Date(Date.now() - REQUEST_TIMES_KEPT_DAYS * 24 * HOUR_MS).toISOString()
  await db.execute(sql`DELETE FROM request_time_hour WHERE hour < ${oldest}::timestamptz`)
  await db.execute(sql`DELETE FROM request_error_hour WHERE hour < ${oldest}::timestamptz`)
}
