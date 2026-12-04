import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

export const ERROR_RENDER_PATH = '/__nuxt_error'

export const MIN_COMPRESS_BYTES = 1024

export type HtmlEncoding = 'br' | 'gzip'

export function negotiateHtmlEncoding(acceptEncoding: string | undefined | null): HtmlEncoding | null {
  if (!acceptEncoding) return null
  const accepted = new Set<string>()
  const refused = new Set<string>()
  for (const part of acceptEncoding.split(',')) {
    const [rawName, ...params] = part.trim().toLowerCase().split(';')
    const trimmed = rawName?.trim()
    if (!trimmed) continue
    const name = trimmed === 'x-gzip' ? 'gzip' : trimmed
    const q = params.map((p) => p.replace(/\s+/g, '')).find((p) => p.startsWith('q='))
    const weight = q === undefined ? 1 : Number(q.slice(2))
    if (!(weight > 0 && weight <= 1)) refused.add(name)
    else accepted.add(name)
  }
  const ok = (coding: HtmlEncoding) =>
    !refused.has(coding) && (accepted.has(coding) || accepted.has('*'))
  if (ok('br')) return 'br'
  if (ok('gzip')) return 'gzip'
  return null
}

export interface RenderedResponse {
  body?: unknown
  headers?: Record<string, string | number | string[] | undefined>
  statusCode?: number
}

function header(headers: RenderedResponse['headers'], name: string): string | undefined {
  if (!headers) return undefined
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name && v !== undefined) return Array.isArray(v) ? v.join(', ') : String(v)
  }
  return undefined
}

function dropHeader(headers: NonNullable<RenderedResponse['headers']>, name: string): void {
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name) Reflect.deleteProperty(headers, k)
}

function setHeader(headers: NonNullable<RenderedResponse['headers']>, name: string, value: string): void {
  dropHeader(headers, name)
  headers[name] = value
}

export function compressRenderedHtml(
  response: RenderedResponse,
  acceptEncoding: string | undefined | null,
  path = '/',
): HtmlEncoding | null {
  if (typeof response.body !== 'string') return null
  if (path === ERROR_RENDER_PATH || path.startsWith(`${ERROR_RENDER_PATH}?`) || path.startsWith(`${ERROR_RENDER_PATH}/`)) return null
  const headers = (response.headers ??= {})
  const vary = header(headers, 'vary')
  if (!vary || !/(^|,)\s*accept-encoding\s*(,|$)/i.test(vary)) {
    setHeader(headers, 'vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding')
  }
  if (!/^text\/html\b/i.test(header(headers, 'content-type') ?? '')) return null
  if (header(headers, 'content-encoding')) return null
  if (response.statusCode === 204 || response.statusCode === 304) return null
  if (Buffer.byteLength(response.body) < MIN_COMPRESS_BYTES) return null
  const encoding = negotiateHtmlEncoding(acceptEncoding)
  if (!encoding) return null
  const raw = Buffer.from(response.body)
  // why(perf): brotli quality 5 gives most of the saving of 11 at a small part of its time, per request
  response.body =
    encoding === 'br'
      ? brotliCompressSync(raw, {
          params: {
            [constants.BROTLI_PARAM_QUALITY]: 5,
            [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
            [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          },
        })
      : gzipSync(raw, { level: 6 })
  setHeader(headers, 'content-encoding', encoding)
  dropHeader(headers, 'content-length')
  return encoding
}
