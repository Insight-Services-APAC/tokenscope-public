export interface EarlyRead {
  url: string
  query?: Record<string, string | number>
}

export const CHROME_READS: readonly EarlyRead[] = [
  { url: '/api/v1/me/inbox?ack_state=unread&limit=1' },
  { url: '/api/v1/me/alert-counts' },
  { url: '/api/v1/meta/build' },
]

export const HOME_READS: readonly EarlyRead[] = [
  { url: '/api/v1/connect/config' },
  { url: '/api/v1/me/instances', query: { limit: 500, spend: 'none' } },
  { url: '/api/v1/me/assignments' },
]

export const EARLY_FETCH_TTL_MS = 10_000

export const HYDRATION_HOLD_MAX_MS = 10_000

interface Pending {
  promise: Promise<unknown>
  at: number
}

const pending = new Map<string, Pending>()

let hydrated: Promise<void> = Promise.resolve()

// why(invariant): a read the browser started before hydration can settle while the page is still hydrating; handing its answer over then makes the browser's first render differ from the server's (a mismatch warning). Its answer is held until hydration ends, while the request itself stays early.
export function holdUntilHydrated(done: Promise<void>): void {
  hydrated = done
}

export function earlyKey(url: string, query?: Record<string, unknown>): string {
  const [path, inline = ''] = url.split('?')
  const params = new URLSearchParams(inline)
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null) params.append(k, String(v))
  }
  params.sort()
  const qs = params.toString()
  return qs ? `${path}?${qs}` : path!
}

export const LAYOUTLESS_PATHS: readonly string[] = ['/login', '/mail/stop', '/oauth/authorize']

export function earlyReadsFor(path: string, signedIn: boolean): readonly EarlyRead[] {
  if (!signedIn) return []
  const bare = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  if (LAYOUTLESS_PATHS.includes(bare)) return []
  return bare === '/' ? [...CHROME_READS, ...HOME_READS] : CHROME_READS
}

export function routePath(pathname: string, baseURL = '/'): string {
  const base = baseURL.endsWith('/') ? baseURL.slice(0, -1) : baseURL
  if (base && (pathname === base || pathname.startsWith(`${base}/`))) return pathname.slice(base.length) || '/'
  return pathname
}

type Fetcher = (url: string, opts?: Record<string, unknown>) => Promise<unknown>

export function startEarlyFetches(reads: readonly EarlyRead[], fetcher: Fetcher, now = Date.now()): void {
  for (const r of reads) {
    const promise = fetcher(r.url, r.query ? { query: r.query } : undefined)
    promise.catch(() => {})
    pending.set(earlyKey(r.url, r.query), { promise, at: now })
  }
}

export function earlyFetch<T = unknown>(url: string, opts: Record<string, unknown> = {}): Promise<T> {
  const rest = { ...opts }
  delete rest.$fetch
  const key = earlyKey(url, rest.query as Record<string, unknown> | undefined)
  const hit = pending.get(key)
  if (hit) {
    pending.delete(key)
    if (Date.now() - hit.at <= EARLY_FETCH_TTL_MS) {
      const gate = hydrated
      return hit.promise.then(
        (v) => gate.then(() => v),
        (e: unknown) => gate.then(() => Promise.reject(e)),
      ) as Promise<T>
    }
  }
  return (globalThis.$fetch as unknown as Fetcher)(url, rest) as Promise<T>
}

export const earlyFetchOption = earlyFetch as unknown as typeof globalThis.$fetch

export function resetEarlyFetches(): void {
  pending.clear()
  hydrated = Promise.resolve()
}
