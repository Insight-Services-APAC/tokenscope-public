// why(security): a key separate from the session HMAC, so a leaked worker key cannot replay user sessions.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { H3Event } from 'h3'
import { createError, getHeader, readRawBody } from 'h3'
import { requireStrongEnvKey } from './key-strength'

const REPLAY_WINDOW_SECONDS = 60

let cachedKey: Buffer | null = null

export function getInternalHmacKey(): Buffer {
  if (cachedKey) return cachedKey
  const raw = requireStrongEnvKey('NUXT_INTERNAL_WORKER_HMAC_KEY')
  cachedKey = Buffer.from(raw, 'utf8')
  return cachedKey
}

export function resetInternalHmacKeyForTests(): void {
  cachedKey = null
}

export function signInternalRequest(opts: {
  timestamp: number
  method: string
  path: string
  body: string
  key?: Buffer
}): string {
  const bodySha = createHash('sha256').update(opts.body).digest('hex')
  const payload = `${opts.timestamp}\n${opts.method.toUpperCase()}\n${opts.path}\n${bodySha}`
  return createHmac('sha256', opts.key ?? getInternalHmacKey()).update(payload).digest('hex')
}

export async function verifyInternalRequest(event: H3Event): Promise<void> {
  // why(security): every auth failure returns the same 401 so probing cannot tell missing, wrong or stale apart.
  const sigHeader = getHeader(event, 'x-internal-signature')
  const tsHeader = getHeader(event, 'x-internal-timestamp')
  if (!sigHeader || !tsHeader) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }
  const ts = Number.parseInt(tsHeader, 10)
  if (!Number.isFinite(ts)) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }
  const now = Math.floor(Date.now() / 1000)
  if (Math.abs(now - ts) > REPLAY_WINDOW_SECONDS) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }
  const rawBody = await readRawBody(event)
  const body =
    rawBody === undefined
      ? ''
      : typeof rawBody === 'string'
        ? rawBody
        : Buffer.from(rawBody as unknown as ArrayBufferLike).toString('utf8')
  const method = event.node.req.method ?? 'POST'
  const path = event.node.req.url ?? ''
  const expected = signInternalRequest({ timestamp: ts, method, path, body })
  if (sigHeader.length !== expected.length) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }
  let ok = false
  try {
    ok = timingSafeEqual(Buffer.from(sigHeader, 'hex'), Buffer.from(expected, 'hex'))
  } catch {
    // why(security): malformed hex fails closed; ok stays false
  }
  if (!ok) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }
}
