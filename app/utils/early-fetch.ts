export interface EarlyRead {
  url: string
  query?: Record<string, string | number>
  takers?: number
}

export const CHROME_READS: readonly EarlyRead[] = [
  { url: '/api/v1/me/inbox?ack_state=unread&limit=1' },
  { url: '/api/v1/me/alert-counts' },
  { url: '/api/v1/meta/build' },
]

export const HOME_READS: readonly EarlyRead[] = [
  { url: '/api/v1/me/instances', query: { limit: 500, spend: 'none' } },
  { url: '/api/v1/me/assignments' },
  { url: '/api/v1/me/default-project' },
  { url: '/api/v1/me/reporting-lines', query: { axis: 'manager' } },
]

export const USAGE_READS: readonly EarlyRead[] = [
  { url: '/api/v1/me/assignments' },
  { url: '/api/v1/me/default-project' },
]

export const USAGE_WINDOW_READS: readonly EarlyRead[] = [
  { url: '/api/v1/me/reporting-lines', query: { axis: 'manager' } },
]

export const AI_BUDGET_READ: EarlyRead = { url: '/api/v1/me/ai-budget' }

export const M365_MY_USAGE_READ: EarlyRead = { url: '/api/v1/me/m365' }
export const M365_BALANCE_READ: EarlyRead = { url: '/api/v1/me/m365/balance' }

const WINDOW_PARAMS = ['month', 'from', 'to'] as const

export interface EarlyContext {
  search?: string
  features?: readonly string[]
}

// why(perf): My usage's window reads carry the chosen month or range, so they start early only on the default window, where the request is known exactly; any other window fetches as before.
function usageReads(ctx: EarlyContext): EarlyRead[] {
  const params = new URLSearchParams(ctx.search ?? '')
  const m365 = ctx.features?.includes('m365-copilot') === true
  // why(invariant): the tool table and the card it mounts ask for the same Microsoft 365 read with the page's window, so it starts early only on the default one.
  if (WINDOW_PARAMS.some((p) => params.has(p))) {
    return m365 ? [...USAGE_READS, M365_BALANCE_READ, M365_MY_USAGE_READ] : [...USAGE_READS]
  }
  const reads = [...USAGE_READS, ...USAGE_WINDOW_READS]
  if (ctx.features?.includes('ai-budget')) reads.push(AI_BUDGET_READ)
  if (m365) reads.push(M365_BALANCE_READ, { ...M365_MY_USAGE_READ, takers: 2 })
  return reads
}

export const EARLY_FETCH_TTL_MS = 10_000

export const HYDRATION_HOLD_MAX_MS = 10_000

export const SHARED_TAKE_MS = 1_000

interface Pending {
  promise: Promise<unknown>
  at: number
  takers?: number
  takenAt?: number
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

export function earlyReadsFor(path: string, signedIn: boolean, ctx: EarlyContext = {}): readonly EarlyRead[] {
  if (!signedIn) return []
  const bare = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  if (LAYOUTLESS_PATHS.includes(bare)) return []
  if (bare === '/') return [...CHROME_READS, ...HOME_READS]
  if (bare === '/usage') return [...CHROME_READS, ...usageReads(ctx)]
  return CHROME_READS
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
    pending.set(earlyKey(r.url, r.query), { promise, at: now, takers: r.takers })
  }
}

export function earlyFetch<T = unknown>(url: string, opts: Record<string, unknown> = {}): Promise<T> {
  const rest = { ...opts }
  delete rest.$fetch
  const key = earlyKey(url, rest.query as Record<string, unknown> | undefined)
  const hit = pending.get(key)
  if (hit) {
    const now = Date.now()
    if ((hit.takers ?? 1) > 1) pending.set(key, { ...hit, takers: hit.takers! - 1, takenAt: hit.takenAt ?? now })
    else pending.delete(key)
    // why(invariant): the second card of a shared read mounts with the first; a later caller may follow a change the person made, so it asks afresh.
    if (now - hit.at <= EARLY_FETCH_TTL_MS && now - (hit.takenAt ?? now) <= SHARED_TAKE_MS) {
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

export const INLINE_READS_GLOBAL = '__tsEarlyReads'

export interface InlineRead {
  at: number
  p: Promise<Response>
}

// why(perf): on a cold load the plugin runs only after every chunk has downloaded and run, about a second after the HTML; a script in the HTML's head starts the same reads as the page is parsed, so they overlap the chunk downloads. The keys are earlyKey strings built on the server from fixed read lists, never from the request, and '<' is escaped so the list cannot close the script tag.
export function inlineReadsScript(reads: readonly EarlyRead[], baseURL = '/'): string | null {
  if (reads.length === 0) return null
  const base = baseURL.endsWith('/') ? baseURL : `${baseURL}/`
  const keys = JSON.stringify(reads.map((r) => earlyKey(r.url, r.query))).replace(/</g, '\\u003c')
  const prefix = JSON.stringify(base).replace(/</g, '\\u003c')
  return `(function(){var k=${keys},b=${prefix},m={},t=Date.now();for(var i=0;i<k.length;i++){var p=fetch(b+k[i].slice(1),{credentials:'same-origin',headers:{accept:'application/json'}});p.catch(function(){});m[k[i]]={at:t,p:p}}window.${INLINE_READS_GLOBAL}=m})()`
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text()
  if (!text) return undefined
  return (res.headers.get('content-type') ?? '').includes('json') ? JSON.parse(text) : text
}

// why(invariant): only a successful answer is taken as is; a failed or refused one (an error status, a 429, a network failure) is asked again through $fetch, so the caller sees $fetch's own error shape and the rate-limit notice still fires.
export function adoptInlineRead(read: EarlyRead, inline: InlineRead, fetcher: Fetcher): Pending {
  const again = () => fetcher(read.url, read.query ? { query: read.query } : undefined)
  const promise = inline.p.then(
    (res) => (res.ok ? bodyOf(res).catch(again) : again()),
    again,
  )
  promise.catch(() => {})
  return { promise, at: inline.at, takers: read.takers }
}

export function startEarlyFetchesFrom(
  reads: readonly EarlyRead[],
  inline: Record<string, InlineRead> | undefined,
  fetcher: Fetcher,
  now = Date.now(),
): void {
  for (const r of reads) {
    const key = earlyKey(r.url, r.query)
    const started = inline?.[key]
    if (started) pending.set(key, adoptInlineRead(r, started, fetcher))
    else startEarlyFetches([r], fetcher, now)
  }
}

export function dropEarlyFetches(): void {
  pending.clear()
}

export function resetEarlyFetches(): void {
  pending.clear()
  hydrated = Promise.resolve()
}
