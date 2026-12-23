import { readCapped } from './read-capped'

export interface ResilientFetchOptions {
  timeoutMs?: number
  retries?: number
  backoffMs?: number
  deadline?: number
  signal?: AbortSignal
}

export class DeadlinePassedError extends Error {
  constructor(host: string) {
    super(`resilientFetch: deadline passed before a request to ${host}`)
    this.name = 'DeadlinePassedError'
  }
}

const cutByDeadline = new WeakSet<object>()

export function markCutByDeadline(err: unknown): void {
  if (typeof err === 'object' && err !== null) cutByDeadline.add(err)
}

const shrunkResponses = new WeakSet<Response>()

export function responseUnderDeadline(res: Response): boolean {
  return shrunkResponses.has(res)
}

export function wasCutByDeadline(err: unknown): boolean {
  return err instanceof DeadlinePassedError || (typeof err === 'object' && err !== null && cutByDeadline.has(err))
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_RETRIES = 2
const DEFAULT_BACKOFF_MS = 1_000
const MAX_WAIT_MS = 30_000
const MAX_DRAIN_BYTES = 64 * 1024

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal))
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

export function parseRetryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null
  if (/^\d+$/.test(header.trim())) return Number(header) * 1000
  if (/[a-z]/i.test(header)) {
    const date = Date.parse(header)
    if (Number.isFinite(date)) return Math.max(0, date - now)
  }
  return null
}

function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

export async function resilientFetch(
  url: string,
  init: RequestInit = {},
  opts: ResilientFetchOptions = {},
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = opts.retries ?? DEFAULT_RETRIES
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS
  const deadline = opts.deadline
  const signal = opts.signal

  let lastError: unknown = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw abortReason(signal)
    let attemptTimeoutMs = timeoutMs
    if (deadline !== undefined) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        lastError ??= new DeadlinePassedError(new URL(url).host)
        break
      }
      attemptTimeoutMs = Math.min(timeoutMs, remaining)
    }
    let res: Response | null = null
    try {
      const timeout = AbortSignal.timeout(attemptTimeoutMs)
      res = await fetch(url, { ...init, signal: signal ? AbortSignal.any([timeout, signal]) : timeout })
    } catch (err) {
      if (signal?.aborted) throw abortReason(signal)
      lastError = err
      if (attemptTimeoutMs < timeoutMs && (err as { name?: unknown } | null)?.name === 'TimeoutError') {
        markCutByDeadline(err)
      }
    }
    if (res && attemptTimeoutMs < timeoutMs) shrunkResponses.add(res)
    if (res && !retryableStatus(res.status)) return res
    if (attempt === retries) {
      if (res) return res
      break
    }
    const retryAfterMs = res ? parseRetryAfterMs(res.headers.get('retry-after')) : null
    const waitMs = Math.min(retryAfterMs ?? backoffMs * 2 ** attempt, MAX_WAIT_MS)
    if (deadline !== undefined && Date.now() + waitMs >= deadline) {
      if (res) return res
      break
    }
    // why(perf): drain the body so undici can reuse the keep-alive connection.
    // why(security): only up to a limit, as a refused answer can be of any size; past it the connection is dropped.
    if (res) await readCapped(res, MAX_DRAIN_BYTES).catch(() => undefined)
    await sleep(waitMs, signal)
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`resilientFetch: all attempts failed for ${new URL(url).host}`)
}
