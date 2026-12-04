// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { compressRenderedHtml, negotiateHtmlEncoding, ERROR_RENDER_PATH, MIN_COMPRESS_BYTES } from '../../../server/utils/compress-html'

const page = `<!DOCTYPE html><html><body>${'<div class="row">TokenScope usage</div>'.repeat(400)}</body></html>`
const html = () => ({ body: page, headers: { 'content-type': 'text/html;charset=utf-8' } as Record<string, string> })

describe('negotiateHtmlEncoding', () => {
  it('prefers brotli, falls back to gzip, refuses q=0 and unknown codings', () => {
    expect(negotiateHtmlEncoding('gzip, deflate, br, zstd')).toBe('br')
    expect(negotiateHtmlEncoding('gzip;q=1.0, br;q=0')).toBe('gzip')
    expect(negotiateHtmlEncoding('BR')).toBe('br')
    expect(negotiateHtmlEncoding('identity')).toBeNull()
    expect(negotiateHtmlEncoding('gzip;q=0')).toBeNull()
    expect(negotiateHtmlEncoding('')).toBeNull()
    expect(negotiateHtmlEncoding(undefined)).toBeNull()
  })

  it('* accepts every coding not listed, and never one listed with q=0', () => {
    expect(negotiateHtmlEncoding('*;q=1, identity;q=0')).toBe('br')
    expect(negotiateHtmlEncoding('*')).toBe('br')
    expect(negotiateHtmlEncoding('*, br;q=0')).toBe('gzip')
    expect(negotiateHtmlEncoding('*, br;q=0, gzip;q=0')).toBeNull()
    expect(negotiateHtmlEncoding('*;q=0')).toBeNull()
    expect(negotiateHtmlEncoding('*;q=0, gzip')).toBe('gzip')
  })

  it('fails closed: every zero spelling, a refusal beside an acceptance, an unreadable weight, x-gzip', () => {
    for (const zero of ['q=0', 'q=0.0', 'q=0.000', 'Q=0', ' q = 0 ']) {
      expect(negotiateHtmlEncoding(`br;${zero}, gzip;${zero}`)).toBeNull()
    }
    expect(negotiateHtmlEncoding('br ; q=0, gzip')).toBe('gzip')
    expect(negotiateHtmlEncoding('br;q=0, br')).toBeNull()
    expect(negotiateHtmlEncoding('br, br;q=0')).toBeNull()
    for (const bad of ['q=abc', 'q=-1', 'q=2', 'q=Infinity']) {
      expect(negotiateHtmlEncoding(`br;${bad}`)).toBeNull()
    }
    expect(negotiateHtmlEncoding('*, br;q=0, x-gzip;q=0')).toBeNull()
    expect(negotiateHtmlEncoding('x-gzip')).toBe('gzip')
    expect(negotiateHtmlEncoding('br;q=0.5')).toBe('br')
  })
})

describe('compressRenderedHtml', () => {
  it('brotli: the body decodes to the same page, with the headers to match', () => {
    const r = html()
    expect(compressRenderedHtml(r, 'gzip, br')).toBe('br')
    expect(Buffer.isBuffer(r.body)).toBe(true)
    expect(brotliDecompressSync(r.body as unknown as Buffer).toString()).toBe(page)
    expect((r.body as unknown as Buffer).length).toBeLessThan(Buffer.byteLength(page) / 5)
    expect(r.headers['content-encoding']).toBe('br')
    expect(r.headers.vary).toBe('Accept-Encoding')
  })

  it('gzip when brotli is not accepted', () => {
    const r = html()
    expect(compressRenderedHtml(r, 'gzip')).toBe('gzip')
    expect(gunzipSync(r.body as unknown as Buffer).toString()).toBe(page)
  })

  it("never the error page's internal render: Nuxt reads that body as text and copies its headers", () => {
    for (const path of [ERROR_RENDER_PATH, `${ERROR_RENDER_PATH}?statusCode=404&url=%2Fnope`]) {
      const r = html()
      expect(compressRenderedHtml(r, 'gzip, br', path)).toBeNull()
      expect(r.body).toBe(page)
      expect(r.headers['content-encoding']).toBeUndefined()
    }
    expect(compressRenderedHtml(html(), 'br', '/__nuxt_errors-are-pages')).toBe('br')
  })

  it('drops a stale Content-Length and keeps an existing Vary', () => {
    const r = { body: page, headers: { 'Content-Type': 'text/html', 'Content-Length': '999', Vary: 'Cookie' } as Record<string, string> }
    compressRenderedHtml(r, 'br')
    expect(Object.keys(r.headers).map((k) => k.toLowerCase())).not.toContain('content-length')
    expect(r.headers.vary).toBe('Cookie, Accept-Encoding')
  })

  it('leaves alone what it must not touch, but still varies on the encoding', () => {
    const cases: Array<{ r: { body: unknown; headers: Record<string, string>; statusCode?: number }; accept: string }> = [
      { r: html(), accept: 'identity' },
      { r: { body: page, headers: { 'content-type': 'application/json' } }, accept: 'br' },
      { r: { body: page, headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } }, accept: 'br' },
      { r: { body: 'x'.repeat(MIN_COMPRESS_BYTES - 1), headers: { 'content-type': 'text/html' } }, accept: 'br' },
      { r: { body: page, headers: { 'content-type': 'text/html' }, statusCode: 304 }, accept: 'br' },
    ]
    for (const { r, accept } of cases) {
      const before = r.body
      expect(compressRenderedHtml(r, accept)).toBeNull()
      expect(r.body).toBe(before)
      expect(r.headers.vary).toBe('Accept-Encoding')
    }
    const buf = { body: Buffer.from(page), headers: { 'content-type': 'text/html' } as Record<string, string> }
    expect(compressRenderedHtml(buf, 'br')).toBeNull()
    expect(buf.headers.vary).toBeUndefined()
  })
})
