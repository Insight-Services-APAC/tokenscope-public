import type { IncomingMessage } from 'node:http'
import { finished } from 'node:stream'
import { createError, getRequestHeader, setResponseHeader, type H3Event } from 'h3'

// why(invariant): the same number as nuxt-security's requestSizeLimiter default; this many bytes or more is refused.
export const MAX_BODY_BYTES = 2_000_000

const BODYLESS = new Set(['GET', 'HEAD', 'OPTIONS'])

function readBelow(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    // why(security): one growing buffer, because keeping each piece lets a body sent byte by byte hold many times its size.
    let body = Buffer.alloc(0)
    let size = 0
    const onData = (chunk: Buffer) => {
      const start = size
      size += chunk.byteLength
      if (size >= limit) {
        // why(security): without a listener the flowing stream drops the rest instead of holding it.
        req.off('data', onData)
        body = Buffer.alloc(0)
        return void resolve(null)
      }
      if (size > body.byteLength) {
        const grown = Buffer.alloc(Math.min(limit, Math.max(size, body.byteLength * 2, 16_384)))
        body.copy(grown, 0, 0, start)
        body = grown
      }
      chunk.copy(body, start)
    }
    // why(invariant): finished() also reports a client that left before this ran, when no stream event would fire.
    finished(req, (err) => (err ? reject(err) : resolve(body.subarray(0, size))))
    req.on('data', onData)
  })
}

function tooLarge() {
  return createError({ statusCode: 413, statusMessage: 'Payload Too Large' })
}

// why(security): h3 reads a body whole, so the size is settled here, before anything reads it.
export async function enforceBodyLimit(event: H3Event, limit: number = MAX_BODY_BYTES): Promise<void> {
  if (BODYLESS.has(event.method)) return
  const declared = getRequestHeader(event, 'content-length')
  if (declared !== undefined) {
    if (Number(declared) >= limit) throw tooLarge()
    return
  }
  if (getRequestHeader(event, 'transfer-encoding') === undefined) return
  const req = event.node.req as IncomingMessage & { rawBody?: Buffer }
  if (req.rawBody !== undefined) return
  let body: Buffer | null
  try {
    body = await readBelow(req, limit)
  } catch {
    throw createError({ statusCode: 400, statusMessage: 'Bad Request' })
  }
  if (body === null) {
    setResponseHeader(event, 'connection', 'close')
    throw tooLarge()
  }
  // why(invariant): h3's readRawBody and toWebRequest take req.rawBody instead of the drained stream; an empty Buffer counts.
  req.rawBody = body
}
