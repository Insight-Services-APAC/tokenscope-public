// why(security): the cache key is the security boundary; it hashes caller identity, resolved authorization, UTC day, copilot mode and whether Microsoft figures are visible.
import { createHash } from 'node:crypto'
import { setHeader } from 'h3'
import type { H3Event } from 'h3'
import { appendServerTiming } from '../observability/request-timing'
import { copilotFinanceMode } from '../reports/copilot-mode'
import { requestClock } from '../utils/request-clock'
import { sql } from 'drizzle-orm'
import { getDb } from '../db'
import type { Session } from '../utils/auth'
import type { ResolvedRegionRequest } from './region-scope'

const MAX_ENTRIES = 256

interface Entry {
  json: string
  expiresAt: number
}

const store = new Map<string, Entry>()
const inflight = new Map<string, Promise<string>>()

export interface ReportCacheStats {
  responseHits: number
  responseMisses: number
  responseJoins: number
  memoHits: number
  memoMisses: number
  memoJoins: number
}
const stats: ReportCacheStats = {
  responseHits: 0,
  responseMisses: 0,
  responseJoins: 0,
  memoHits: 0,
  memoMisses: 0,
  memoJoins: 0,
}

export function reportCacheStats(): ReportCacheStats {
  return { ...stats }
}

let generation = 0

export function resetReportCache(): void {
  generation++
  store.clear()
  inflight.clear()
  visibleMemo = null
  for (const k of Object.keys(stats) as (keyof ReportCacheStats)[]) stats[k] = 0
}

export function reportCacheTtlMs(): number {
  const raw = process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
  if (raw !== undefined && raw !== '') {
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
  }
  return process.env.VITEST === 'true' ? 0 : 60_000
}

export function identityKey(session: Session): string {
  return [session.teammateId, session.role, session.regionId, session.orgPath].join('|')
}

export function regionRequestKey(req: ResolvedRegionRequest): string {
  const g = req.grant
  const grant = `${g.tab}:${g.allRegions}:${g.crossRegion}:${g.ownRegion}:${g.landing}`
  return req.width === 'all-regions'
    ? `all|${grant}`
    : `region|${grant}|${req.scope.scopeKey}`
}

export function normalizedQuery(query: Record<string, unknown>): string {
  return JSON.stringify(
    Object.entries(query)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
}

function hashKey(material: readonly (string | null | undefined)[]): string {
  return createHash('sha256')
    .update(JSON.stringify(material))
    .digest('hex')
}

function readFresh(key: string, now: number): string | undefined {
  const e = store.get(key)
  if (!e) return undefined
  if (e.expiresAt <= now) {
    store.delete(key)
    return undefined
  }
  return e.json
}

function write(key: string, json: string, ttlMs: number, now: number): void {
  store.set(key, { json, expiresAt: now + ttlMs })
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

type Kind = 'response' | 'memo'

type CacheOutcome = 'hit' | 'miss' | 'join'

async function cached<T>(
  kind: Kind,
  keyMaterial: readonly (string | null | undefined)[],
  compute: () => Promise<T>,
  onOutcome?: (outcome: CacheOutcome) => void,
  startedAt: number = generation,
): Promise<T> {
  const ttlMs = reportCacheTtlMs()
  if (ttlMs <= 0) return compute()
  const key = `${kind}:${hashKey(keyMaterial)}`
  const now = Date.now()

  const fresh = readFresh(key, now)
  if (fresh !== undefined) {
    stats[kind === 'response' ? 'responseHits' : 'memoHits']++
    onOutcome?.('hit')
    return JSON.parse(fresh) as T
  }

  const joined = inflight.get(key)
  if (joined) {
    stats[kind === 'response' ? 'responseJoins' : 'memoJoins']++
    onOutcome?.('join')
    return JSON.parse(await joined) as T
  }

  stats[kind === 'response' ? 'responseMisses' : 'memoMisses']++
  onOutcome?.('miss')
  const run = (async () => {
    const value = await compute()
    const json = JSON.stringify(value)
    if (startedAt === generation) write(key, json, ttlMs, Date.now())
    return json
  })()
  inflight.set(key, run)
  try {
    return JSON.parse(await run) as T
  } finally {
    if (inflight.get(key) === run) inflight.delete(key)
  }
}

// why(perf): a visibility answer under a second old is reused, so most requests pay no extra statement and a caller arriving mid-flight still reaches the in-flight join in the same tick; concurrent cold lookups may each query, and a report can lag a tenant change by up to the cache lifetime.
const VISIBLE_MEMO_MS = 1000
let visibleMemo: { key: string; at: number } | null = null

function visibleKeyNow(): string | null {
  return visibleMemo !== null && Date.now() - visibleMemo.at < VISIBLE_MEMO_MS ? visibleMemo.key : null
}

async function microsoftVisibleKey(): Promise<string> {
  const known = visibleKeyNow()
  if (known !== null) return known
  const startedAt = generation
  const [row] = [...(await getDb().execute<{ v: boolean }>(sql`SELECT public.m365_usage_visible() AS v`))]
  const key = `m365:${row?.v === true}`
  if (startedAt === generation) visibleMemo = { key, at: Date.now() }
  return key
}

export async function withReportCache<T>(
  event: H3Event,
  keyMaterial: readonly (string | null | undefined)[],
  compute: () => Promise<T>,
  opts: { m365?: boolean } = {},
): Promise<T> {
  const ttlMs = reportCacheTtlMs()
  if (ttlMs <= 0) return compute()
  const utcDay = requestClock(event).today
  const startedAt = generation
  // why(invariant): a route that already resolved visibility for its own readers passes it, so the key and the readers agree and no second lookup is sent.
  const m365Key = opts.m365 !== undefined ? `m365:${opts.m365}` : (visibleKeyNow() ?? (await microsoftVisibleKey()))
  let outcome: CacheOutcome | undefined
  const value = await cached(
    'response',
    [...keyMaterial, utcDay, copilotFinanceMode(), m365Key],
    compute,
    (o) => {
      outcome = o
    },
    startedAt,
  )
  setHeader(event, 'cache-control', `private, max-age=${Math.floor(ttlMs / 1000)}`)
  setHeader(event, 'vary', 'Cookie')
  if (outcome !== undefined) appendServerTiming(event, `cache;desc=${outcome}`)
  return value
}

export async function memoizedScan<T>(
  keyMaterial: readonly (string | null | undefined)[],
  compute: () => Promise<T>,
): Promise<T> {
  if (reportCacheTtlMs() <= 0) return compute()
  const startedAt = generation
  return cached('memo', [...keyMaterial, visibleKeyNow() ?? (await microsoftVisibleKey())], compute, undefined, startedAt)
}
