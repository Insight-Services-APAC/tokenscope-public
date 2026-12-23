import { describe, it, expect } from 'vitest'
import type { H3Event } from 'h3'
import {
  MAX_SSR_FETCHES,
  documentTimingComponents,
  isDocumentRequest,
  markDocumentRender,
  recordSsrFetch,
  ssrFetchName,
} from '../../../server/observability/document-timing'
import { createRequestTimingStore, type RequestTimingStore } from '../../../server/observability/request-timing'

const UUID = '9a1e0000-0000-4000-8000-000000000001'

function pageStore(): RequestTimingStore {
  return { ...createRequestTimingStore(), fetches: [] }
}

function eventWith(context: Record<string, unknown>): H3Event {
  return { context } as unknown as H3Event
}

describe('ssrFetchName: a page read is named by its route pattern only', () => {
  it('names an API route by its words after /api/v1', () => {
    expect(ssrFetchName('/api/v1/me/home')).toBe('ssr-me-home')
    expect(ssrFetchName('/api/v1/me/ai-budget')).toBe('ssr-me-ai-budget')
    expect(ssrFetchName('/api/v1/m365/me')).toBe('ssr-m365-me')
    expect(ssrFetchName('/api/health')).toBe('ssr-health')
  })

  it('turns every route parameter into id and a wildcard into any', () => {
    expect(ssrFetchName('/api/v1/projects/:id/summary')).toBe('ssr-projects-id-summary')
    expect(ssrFetchName('/api/v1/me/projects/:code')).toBe('ssr-me-projects-id')
    expect(ssrFetchName('/api/v1/me/projects/:code/outlook')).toBe('ssr-me-projects-id-outlook')
    expect(ssrFetchName('/api/v1/admin/region/:regionId/units')).toBe('ssr-admin-region-id-units')
    expect(ssrFetchName('/api/v1/mcp/**')).toBe('ssr-mcp-any')
    expect(ssrFetchName('/api/v1/mcp/**:path')).toBe('ssr-mcp-any')
  })

  it('strips a query string and a fragment', () => {
    expect(ssrFetchName('/api/v1/me/usage?month=2026-12&email=alice@example.com')).toBe('ssr-me-usage')
    expect(ssrFetchName('/api/v1/me/usage#alice')).toBe('ssr-me-usage')
  })

  it('never keeps a value: uuids, numbers, emails and odd words become id', () => {
    expect(ssrFetchName(`/api/v1/projects/${UUID}`)).toBe('ssr-projects-id')
    expect(ssrFetchName('/api/v1/projects/9a1e000000004000800000000000000a')).toBe('ssr-projects-id')
    expect(ssrFetchName('/api/v1/teammates/12345')).toBe('ssr-teammates-id')
    expect(ssrFetchName('/api/v1/teammates/alice@example.com/usage')).toBe('ssr-teammates-id-usage')
    expect(ssrFetchName('/api/v1/teammates/Alice%20Smith')).toBe('ssr-teammates-id')
    expect(ssrFetchName('/api/v1/teammates/a"b;dur=1')).toBe('ssr-teammates-id')
  })

  it('a missing or malformed pattern is unmatched, never the raw path', () => {
    expect(ssrFetchName(undefined)).toBe('ssr-unmatched')
    expect(ssrFetchName(null)).toBe('ssr-unmatched')
    expect(ssrFetchName(42)).toBe('ssr-unmatched')
    expect(ssrFetchName('api/v1/me')).toBe('ssr-unmatched')
    expect(ssrFetchName('/api/v1/')).toBe('ssr-root')
  })

  it('always yields a Server-Timing token of fixed words, bounded in length', () => {
    const long = `/api/v1/${'abcdefgh/'.repeat(40)}`
    for (const p of ['/api/v1/me/home', `/api/v1/x/${UUID}?q=1`, long, '/api/v1/A_B/c.d']) {
      const name = ssrFetchName(p)
      expect(name).toMatch(/^[a-z0-9-]+$/)
      expect(name.length).toBeLessThanOrEqual(96)
    }
  })
})

describe('isDocumentRequest: which requests are page documents', () => {
  it('a GET or HEAD for a page path is a document, with or without a query', () => {
    expect(isDocumentRequest('GET', '/')).toBe(true)
    expect(isDocumentRequest('GET', '/usage')).toBe(true)
    expect(isDocumentRequest('GET', '/usage?month=2026-12')).toBe(true)
    expect(isDocumentRequest('HEAD', `/projects/${UUID}`)).toBe(true)
    expect(isDocumentRequest('GET', '/projects/acme.v2')).toBe(true)
  })

  it('API routes, build assets, internal Nuxt paths and payloads are not', () => {
    expect(isDocumentRequest('GET', '/api/v1/me/home')).toBe(false)
    expect(isDocumentRequest('GET', '/_nuxt/entry.js')).toBe(false)
    expect(isDocumentRequest('GET', '/__nuxt_error')).toBe(false)
    expect(isDocumentRequest('GET', '/__nuxt_island/x')).toBe(false)
    expect(isDocumentRequest('GET', '/usage/_payload.json')).toBe(false)
    expect(isDocumentRequest('GET', '/usage/_payload.json?x=1')).toBe(false)
  })

  it('a write, or a request with no path, is not', () => {
    expect(isDocumentRequest('POST', '/usage')).toBe(false)
    expect(isDocumentRequest(undefined, '/usage')).toBe(false)
    expect(isDocumentRequest('GET', undefined)).toBe(false)
    expect(isDocumentRequest('GET', 'usage')).toBe(false)
  })
})

describe('recordSsrFetch: one entry per read the render waited on', () => {
  it('records the matched pattern, the start offset, the duration and the read\'s db time', () => {
    const parent = pageStore()
    parent.startedAt = 1000
    const inner = { ...createRequestTimingStore(), startedAt: 1012.5, dbMs: 251 }
    const event = eventWith({ matchedRoute: { path: '/api/v1/me/home' } })
    recordSsrFetch(parent, event, inner, 1469.5)
    expect(parent.fetches).toEqual([{ name: 'ssr-me-home', at: 12.5, ms: 457, dbMs: 251 }])
  })

  it('never throws and records nothing when the event cannot be read', () => {
    const parent = pageStore()
    const event = {
      get context(): never {
        throw new Error('boom')
      },
    } as unknown as H3Event
    expect(() => recordSsrFetch(parent, event, createRequestTimingStore(), performance.now())).not.toThrow()
    expect(parent.fetches).toEqual([])
  })

  it('skips a read whose clock is not a number, and a store that is not a page', () => {
    const parent = pageStore()
    const inner = { ...createRequestTimingStore(), dbMs: Number.NaN }
    recordSsrFetch(parent, eventWith({}), inner, performance.now())
    expect(parent.fetches).toEqual([])
    const api = createRequestTimingStore()
    recordSsrFetch(api, eventWith({}), createRequestTimingStore(), performance.now())
    expect(api.fetches).toBeUndefined()
  })

  it('stops at the cap, so the header stays bounded', () => {
    const parent = pageStore()
    for (let i = 0; i < MAX_SSR_FETCHES + 5; i++) {
      recordSsrFetch(parent, eventWith({ matchedRoute: { path: '/api/v1/me' } }), createRequestTimingStore(), performance.now())
    }
    expect(parent.fetches).toHaveLength(MAX_SSR_FETCHES)
  })
})

describe('markDocumentRender: only a page store is marked, once', () => {
  it('marks a page store when the renderer starts, and keeps the first mark', () => {
    const store = pageStore()
    const event = eventWith({ __requestTiming: store })
    markDocumentRender(event)
    const first = store.renderStartedAt
    expect(first).toBeTypeOf('number')
    markDocumentRender(event)
    expect(store.renderStartedAt).toBe(first)
  })

  it('leaves an API store and an event with no store alone, and never throws', () => {
    const api = createRequestTimingStore()
    markDocumentRender(eventWith({ __requestTiming: api }))
    expect(api.renderStartedAt).toBeUndefined()
    expect(() => markDocumentRender(eventWith({}))).not.toThrow()
    expect(() => markDocumentRender(undefined)).not.toThrow()
    const broken = {
      get context(): never {
        throw new Error('boom')
      },
    } as unknown as H3Event
    expect(() => markDocumentRender(broken)).not.toThrow()
  })
})

describe('documentTimingComponents: the page header', () => {
  it('writes db, stmts, app and render, each read by start time, duplicates numbered, then the two parts that add up to app', () => {
    const store = pageStore()
    store.startedAt = 0
    store.renderStartedAt = 40
    store.dbMs = 12.34
    store.stmts = 3
    store.fetches = [
      { name: 'ssr-me-home', at: 50, ms: 457.04, dbMs: 251 },
      { name: 'ssr-me', at: 5, ms: 30, dbMs: 4.44 },
      { name: 'ssr-me-home', at: 60, ms: 10, dbMs: 1 },
    ]
    expect(documentTimingComponents(store, 1500).join(', ')).toBe(
      'db;dur=12.3, stmts;desc="3", app;dur=1500.0, render;dur=1460.0, ' +
        'ssr-me;dur=30.0;desc="at 5.0 db 4.4", ' +
        'ssr-me-home;dur=457.0;desc="at 50.0 db 251.0", ' +
        'ssr-me-home-2;dur=10.0;desc="at 60.0 db 1.0", ' +
        'reads;dur=487.0, rest;dur=1013.0',
    )
  })

  it('drops an entry whose name is not a fixed word', () => {
    const store = pageStore()
    store.fetches = [{ name: 'alice@example.com', at: 0, ms: 1, dbMs: 0 }]
    expect(documentTimingComponents(store, performance.now()).join(', ')).not.toContain('alice')
  })
})
