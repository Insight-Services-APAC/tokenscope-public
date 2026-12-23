// @vitest-environment node
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, createError, createRouter, defineEventHandler, setResponseStatus, toNodeListener, type H3Event } from 'h3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TIME_BANDS, bandOf, buildLabel, percentileMs } from '../../../shared/observability/request-times'
import { errorClassOf, failedRouteName, recordServed, resetRequestRecord, routeName, saveRequestRecord } from '../../../server/observability/request-record'
import { wrapAppHandlerWithTiming, writeServerTiming } from '../../../server/observability/request-timing'
import { markDocumentRender } from '../../../server/observability/document-timing'

type Row = { hour: number; route: string; bands?: number[]; errorClass?: string; errors?: number; lastAt?: number }

// why(invariant): the rows are read from the JSON the statement carries, so the test sees exactly what would be stored.
function fakeDb(fail = false) {
  const rows: Row[] = []
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<void>) => {
      const held: Row[] = []
      await fn({
        execute: async (q: { queryChunks: unknown[] }) => {
          for (const c of q.queryChunks) if (typeof c === 'string' && c.startsWith('[')) held.push(...(JSON.parse(c) as Row[]))
        },
      })
      if (fail) throw new Error('down')
      rows.push(...held)
    },
  }
  return { db: db as unknown as Parameters<typeof saveRequestRecord>[0], rows }
}

beforeEach(resetRequestRecord)
afterEach(() => {
  resetRequestRecord()
  delete process.env.NUXT_SERVER_TIMING
})

describe('time bands', () => {
  it('give a percentile within a twentieth of the true one, from 5 ms to 4 minutes', () => {
    for (const ms of [6, 40, 333, 1_700, 9_999, 45_000, 118_000, 239_000]) {
      const bands = Array.from({ length: TIME_BANDS }, () => 0)
      bands[bandOf(ms)] = 1
      expect(Math.abs(percentileMs(bands, 0.5)! / ms - 1)).toBeLessThan(0.055)
    }
  })

  it('put 0, a negative and an endless time in the first and last band', () => {
    expect(bandOf(0)).toBe(0)
    expect(bandOf(-3)).toBe(0)
    expect(bandOf(Number.NaN)).toBe(0)
    expect(bandOf(9e9)).toBe(TIME_BANDS - 1)
  })

  it('read the 95th of 100 from the slow end, and nothing from no requests', () => {
    const bands = Array.from({ length: TIME_BANDS }, () => 0)
    bands[bandOf(50)] = 94
    bands[bandOf(2_000)] = 6
    expect(percentileMs(bands, 0.5)).toBeLessThan(60)
    expect(percentileMs(bands, 0.95)).toBeGreaterThan(1_800)
    expect(percentileMs([], 0.5)).toBeNull()
  })
})

describe('what is kept of a request', () => {
  it('is the pattern of its route, never its address', () => {
    expect(routeName('GET', '/api/v1/me/projects/:code/sessions/:sid', undefined)).toBe('GET /api/v1/me/projects/[code]/sessions/[sid]')
    expect(routeName('GET', '/**', '/projects/:code()')).toBe('/projects/[code]')
    expect(routeName('GET', '/**', '/help/:slug(.*)*')).toBe('/help/[slug]')
    expect(routeName('GET', '/**', undefined)).toBeNull()
    expect(routeName('GET', undefined, undefined)).toBeNull()
    expect(routeName('POST', '/mcp', undefined)).toBeNull()
    expect(failedRouteName('POST', '/mcp')).toBe('POST /mcp')
    expect(failedRouteName('GET', '/**')).toBe('GET (no route)')
    expect(failedRouteName('GET', undefined)).toBe('GET (no route)')
  })

  it("is the innermost error's class name, and never a message or a name that is not a word", () => {
    class PostgresError extends Error {}
    const wrapped = createError({ statusCode: 500, message: 'secret-project failed', cause: new Error('x', { cause: new PostgresError('row of a person') }) })
    expect(errorClassOf(wrapped, 500)).toBe('PostgresError')
    expect(errorClassOf(createError({ statusCode: 503, message: 'secret' }), 503)).toBe('HTTP 503')
    const odd = new Error('x')
    odd.name = 'someone@example.invalid failed'
    expect(errorClassOf(odd, 500)).toBe('HTTP 500')
    expect(errorClassOf('text thrown', 500)).toBe('HTTP 500')
    class DrizzleQueryError extends Error {}
    expect(errorClassOf(new DrizzleQueryError('q', { cause: new Error('connect ECONNREFUSED') }), 500)).toBe('DrizzleQueryError')
    expect(errorClassOf(new Error('x'), 500)).toBe('Error')
  })

  it('leaves out refusals and redirects, which end early', async () => {
    for (const status of [302, 401, 404]) recordServed({ route: '/a', ms: 1, status })
    const { db, rows } = fakeDb()
    expect(await saveRequestRecord(db, 'b')).toBe(0)
    expect(rows).toEqual([])
  })

  it('adds up within an hour, and starts another row in the next', async () => {
    const hour = Date.UTC(2026, 11, 23, 5)
    recordServed({ route: '/a', ms: 50, status: 200 }, hour + 1)
    recordServed({ route: '/a', ms: 50, status: 200 }, hour + 3_599_999)
    recordServed({ route: '/a', ms: 50, status: 200 }, hour + 3_600_000)
    const { db, rows } = fakeDb()
    await saveRequestRecord(db, 'b')
    expect(rows.map((r) => [r.hour - hour, r.bands![bandOf(50)]])).toEqual([[0, 2], [3_600_000, 1]])
  })

  it('comes back after a failed save, added to what was served meanwhile, and is saved once', async () => {
    recordServed({ route: '/a', ms: 50, status: 200 }, 1)
    recordServed({ route: '/a', ms: 50, status: 500, error: new TypeError('x') }, 1)
    await expect(saveRequestRecord(fakeDb(true).db, 'b')).rejects.toThrow('down')
    recordServed({ route: '/a', ms: 50, status: 200 }, 2)
    const { db, rows } = fakeDb()
    await saveRequestRecord(db, 'b')
    expect(rows.find((r) => r.bands)!.bands![bandOf(50)]).toBe(2)
    expect(rows.find((r) => r.errorClass)).toMatchObject({ errorClass: 'TypeError', errors: 1 })
    expect(await saveRequestRecord(db, 'b')).toBe(0)
  })
})

describe('the build in words', () => {
  it('names the build, since two deploys can carry one version', () => {
    expect(buildLabel('1.0.14+a1b2c3d4')).toBe('1.0.14 (a1b2c3d4)')
    expect(buildLabel('unknown')).toBe('unknown')
  })
})

describe('a real server', () => {
  let server: Server
  let base: string

  beforeEach(async () => {
    const app = createApp({ onBeforeResponse: (event) => writeServerTiming(event) })
    const inner = async (path: string) => {
      const event = { method: 'GET', path, context: {}, node: { req: { method: 'GET', url: path, headers: {} }, res: { statusCode: 200, headersSent: true } } } as unknown as H3Event
      event.context.matchedRoute = { path: path.replace(/\/P-1$/, '/:code') } as never
      await wrapAppHandlerWithTiming(async () => { await new Promise((r) => setTimeout(r, 30)) })(event)
    }
    const router = createRouter()
    router.get('/api/v1/fine/:id', defineEventHandler(() => ({ ok: true })))
    router.get('/api/v1/broken/:id', defineEventHandler(() => { throw new RangeError('P-SECRET') }))
    router.get('/api/v1/away', defineEventHandler((event) => { setResponseStatus(event, 503); return { ok: false } }))
    router.get('/**', defineEventHandler(async (event) => {
      if (event.path.startsWith('/projects/')) {
        event.context.pagePattern = '/projects/:code()'
        markDocumentRender(event)
      }
      await Promise.all([inner('/api/v1/me/projects/P-1'), inner('/api/v1/me/capabilities')])
      await new Promise((r) => setTimeout(r, 20))
      return '<html></html>'
    }))
    app.use(router)
    app.handler = wrapAppHandlerWithTiming(app.handler) as typeof app.handler
    server = createServer(toNodeListener(app))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(() => new Promise<void>((r) => server.close(() => r())))

  const saved = async () => {
    const { db, rows } = fakeDb()
    await saveRequestRecord(db, 'b')
    return rows
  }

  it("splits a page's time into its reads and the rest, and keeps the page and its reads by pattern", async () => {
    const res = await fetch(`${base}/projects/P-1.app?x=secret`)
    await res.text()
    const header = res.headers.get('server-timing')!
    const dur = (name: string) => Number(new RegExp(`(?:^|, )${name};dur=([\\d.]+)`).exec(header)![1])
    expect(dur('ssr-me-projects-id')).toBeGreaterThan(20)
    expect(dur('ssr-me-capabilities')).toBeGreaterThan(20)
    expect(Math.abs(dur('reads') + dur('rest') - dur('app'))).toBeLessThan(0.3)
    expect(dur('reads')).toBeLessThan(dur('ssr-me-projects-id') + dur('ssr-me-capabilities'))
    expect(header).not.toMatch(/P-1|secret/i)
    const rows = await saved()
    expect(rows.map((r) => r.route).sort()).toEqual(['/projects/[code]', 'GET /api/v1/me/capabilities', 'GET /api/v1/me/projects/[code]'])
    expect(JSON.stringify(rows)).not.toMatch(/P-1|secret/i)
  })

  it('counts a thrown error and a 5xx answer once each, by route and class', async () => {
    for (const path of ['/api/v1/broken/7', '/api/v1/away', '/api/v1/fine/7']) await (await fetch(`${base}${path}`)).text()
    const rows = await saved()
    expect(rows.filter((r) => r.errorClass).map((r) => [r.route, r.errorClass, r.errors])).toEqual([
      ['GET /api/v1/away', 'HTTP 503', 1],
      ['GET /api/v1/broken/[id]', 'RangeError', 1],
    ])
    expect(rows.filter((r) => r.bands).map((r) => r.route)).toEqual(['GET /api/v1/fine/[id]'])
    expect(JSON.stringify(rows)).not.toContain('SECRET')
  })

  it('writes no header and keeps nothing for a page the router did not name, a file, or with timing off', async () => {
    for (const path of ['/nowhere', '/_nuxt/entry.js', '/logo.svg']) {
      const res = await fetch(`${base}${path}`)
      await res.text()
      expect(res.headers.get('server-timing')).toBeNull()
    }
    expect((await saved()).filter((r) => r.route.startsWith('/'))).toEqual([])
    process.env.NUXT_SERVER_TIMING = 'off'
    const res = await fetch(`${base}/projects/P-1`)
    await res.text()
    expect(res.headers.get('server-timing')).toBeNull()
    expect(await saved()).toEqual([])
  })
})
