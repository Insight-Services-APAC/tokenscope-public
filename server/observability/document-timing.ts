// why(security): a page document's Server-Timing names each internal read by the route pattern it matched, never by the path it was called with, so no id, email or query value reaches the header.
import type { H3Event } from 'h3'
import type { RequestTimingStore } from './request-timing'

export interface SsrFetchTiming {
  name: string
  at: number
  ms: number
  dbMs: number
}

export const MAX_SSR_FETCHES = 40

const ROUTE_WORD = /^[a-z][a-z0-9-]{0,47}$/
const UUID_LIKE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i
const TIMING_NAME = /^[a-z0-9-]+$/

// why(invariant): a project code may hold a dot, so a dot never rules a path out; the renderer's own mark decides which responses carry the header
export function isDocumentRequest(method: string | undefined, path: string | undefined): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  if (typeof path !== 'string' || !path.startsWith('/')) return false
  if (path.startsWith('/api/') || path.startsWith('/_')) return false
  const pathname = path.split(/[?#]/, 1)[0] ?? ''
  return !pathname.endsWith('/_payload.json')
}

export function ssrFetchName(pattern: unknown): string {
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) return 'ssr-unmatched'
  const path = (pattern.split(/[?#]/, 1)[0] ?? '').replace(/^\/api\/(?:v\d+\/)?/, '/')
  const words = path
    .split('/')
    .filter((w) => w.length > 0)
    .map((w) => {
      if (w.includes('*')) return 'any'
      if (w.startsWith(':') || UUID_LIKE.test(w) || !ROUTE_WORD.test(w)) return 'id'
      return w
    })
  return `ssr-${words.length > 0 ? words.join('-') : 'root'}`.slice(0, 96)
}

function contextStore(event: H3Event | undefined): RequestTimingStore | undefined {
  const ctx = event?.context as Record<string, unknown> | undefined
  return ctx?.__requestTiming as RequestTimingStore | undefined
}

export function documentStoreOf(event: H3Event | undefined): RequestTimingStore | undefined {
  const store = contextStore(event)
  return store?.fetches !== undefined ? store : undefined
}

export function markDocumentRender(event: H3Event | undefined): void {
  try {
    const store = documentStoreOf(event)
    if (store !== undefined && store.renderStartedAt === undefined) store.renderStartedAt = performance.now()
  } catch {
    // why(invariant): timing never breaks a render; a failure here only leaves the header out
  }
}

export function recordSsrFetch(
  parent: RequestTimingStore,
  event: H3Event,
  inner: RequestTimingStore,
  now: number,
): void {
  try {
    const fetches = parent.fetches
    if (fetches === undefined || fetches.length >= MAX_SSR_FETCHES) return
    const matched = (event.context as { matchedRoute?: { path?: unknown } } | undefined)?.matchedRoute
    const at = inner.startedAt - parent.startedAt
    const ms = now - inner.startedAt
    if (!Number.isFinite(at) || !Number.isFinite(ms) || !Number.isFinite(inner.dbMs)) return
    fetches.push({ name: ssrFetchName(matched?.path), at: Math.max(0, at), ms: Math.max(0, ms), dbMs: Math.max(0, inner.dbMs) })
  } catch {
    // why(invariant): timing never breaks a read; a failure here only leaves this read out of the header
  }
}

export function documentTimingComponents(store: RequestTimingStore, now: number): string[] {
  const out = [`db;dur=${store.dbMs.toFixed(1)}, stmts;desc="${store.stmts}", app;dur=${(now - store.startedAt).toFixed(1)}`]
  if (store.renderStartedAt !== undefined) out.push(`render;dur=${(now - store.renderStartedAt).toFixed(1)}`)
  const seen = new Map<string, number>()
  const fetches = [...(store.fetches ?? [])].sort((a, b) => a.at - b.at)
  for (const f of fetches) {
    if (!TIMING_NAME.test(f.name)) continue
    const n = (seen.get(f.name) ?? 0) + 1
    seen.set(f.name, n)
    const name = n === 1 ? f.name : `${f.name}-${n}`
    out.push(`${name};dur=${f.ms.toFixed(1)};desc="at ${f.at.toFixed(1)} db ${f.dbMs.toFixed(1)}"`)
  }
  if (fetches.length > 0) {
    // why(invariant): reads run side by side, so their own times can add up to more than the page took. reads is the time at least one ran and rest all the other time: those two add up to app.
    let covered = 0
    let end = 0
    for (const f of fetches) {
      covered += Math.max(0, f.at + f.ms - Math.max(end, f.at))
      end = Math.max(end, f.at + f.ms)
    }
    out.push(`reads;dur=${covered.toFixed(1)}, rest;dur=${(now - store.startedAt - covered).toFixed(1)}`)
  }
  return out
}
