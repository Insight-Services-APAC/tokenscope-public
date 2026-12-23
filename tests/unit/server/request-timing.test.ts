import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createApp, createRouter, eventHandler, toWebHandler, type H3Event } from 'h3'
import { markDocumentRender } from '../../../server/observability/document-timing'
import {
  type RequestTimingStore,
  requestTimingStorage,
  createRequestTimingStore,
  wrapAppHandlerWithTiming,
  writeServerTiming,
  appendServerTiming,
  timePhase,
  noteTiming,
  nextReadLabel,
  recordReadTiming,
  recordWaveTiming,
} from '../../../server/observability/request-timing'
import { withReportCache, resetReportCache } from '../../../server/reporting/report-cache'

vi.mock('../../../server/db', () => ({
  getDb: () => ({ execute: async () => [{ v: true }] }),
}))

function fakeEvent(path = '/api/v1/probe', sent = false) {
  const headers: Record<string, unknown> = {}
  const event = {
    method: 'GET',
    path,
    context: {},
    node: {
      req: { method: 'GET', url: path, headers: {} },
      res: {
        setHeader(name: string, value: unknown) {
          headers[String(name).toLowerCase()] = value
        },
        getHeader(name: string) {
          return headers[String(name).toLowerCase()]
        },
        removeHeader(name: string) {
          Reflect.deleteProperty(headers, String(name).toLowerCase())
        },
        get headersSent() {
          return sent
        },
      },
    },
  }
  return { event: event as unknown as H3Event, headers: () => headers }
}

const timing = (headers: () => Record<string, unknown>) =>
  headers()['server-timing'] as string | undefined

beforeEach(() => {
  resetReportCache()
  delete process.env.NUXT_SERVER_TIMING
  delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
})

afterEach(() => {
  requestTimingStorage.disable()
  delete process.env.NUXT_SERVER_TIMING
  delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
})

describe('wrapAppHandlerWithTiming — the root-handler wrap', () => {
  it('runs an /api handler INSIDE a fresh store (and the store ends with it)', async () => {
    const { event } = fakeEvent('/api/v1/reports/region')
    let seen: unknown
    const wrapped = wrapAppHandlerWithTiming(async () => {
      await Promise.resolve()
      seen = requestTimingStorage.getStore()
    })
    await wrapped(event)
    expect(seen).toMatchObject({ dbMs: 0, stmts: 0 })
    expect(requestTimingStorage.getStore()).toBeUndefined()
  })

  it('does not bind for non-API paths (static assets excluded, §O1)', async () => {
    const { event } = fakeEvent('/_nuxt/entry.js')
    let seen: unknown = 'sentinel'
    const wrapped = wrapAppHandlerWithTiming(() => {
      seen = requestTimingStorage.getStore()
    })
    await wrapped(event)
    expect(seen).toBeUndefined()
  })

  it('NUXT_SERVER_TIMING=off binds nothing', async () => {
    process.env.NUXT_SERVER_TIMING = 'off'
    const { event } = fakeEvent()
    let seen: unknown = 'sentinel'
    const wrapped = wrapAppHandlerWithTiming(() => {
      seen = requestTimingStorage.getStore()
    })
    await wrapped(event)
    expect(seen).toBeUndefined()
  })
})

describe('writeServerTiming — the beforeResponse write', () => {
  it('formats db;dur (1dp), stmts;desc quoted, app;dur (dr-M3)', () => {
    const { event, headers } = fakeEvent()
    const store = createRequestTimingStore()
    store.dbMs = 12.34
    store.stmts = 4
    requestTimingStorage.run(store, () => writeServerTiming(event))
    expect(timing(headers)).toMatch(/^db;dur=12\.3, stmts;desc="4", app;dur=\d+\.\d$/)
  })

  it('no store → no header (the dr-H1 documented gap: unbound paths stay bare)', () => {
    const { event, headers } = fakeEvent()
    writeServerTiming(event)
    expect(timing(headers)).toBeUndefined()
  })

  it('a store bled onto a non-API event writes nothing (enterWith leak guard)', () => {
    const { event, headers } = fakeEvent('/login')
    requestTimingStorage.run(createRequestTimingStore(), () => writeServerTiming(event))
    expect(timing(headers)).toBeUndefined()
  })

  it('NUXT_SERVER_TIMING=off strips the write even with a live store', () => {
    const { event, headers } = fakeEvent()
    process.env.NUXT_SERVER_TIMING = 'off'
    requestTimingStorage.run(createRequestTimingStore(), () => writeServerTiming(event))
    expect(timing(headers)).toBeUndefined()
  })

  it('never throws after headersSent — a late hook is a silent no-op (dr-H1)', () => {
    const { event, headers } = fakeEvent('/api/v1/probe', true)
    expect(() =>
      requestTimingStorage.run(createRequestTimingStore(), () => writeServerTiming(event)),
    ).not.toThrow()
    expect(timing(headers)).toBeUndefined()
  })

  it('appends after a cache;desc marker the handler set (comma-composed)', () => {
    const { event, headers } = fakeEvent()
    appendServerTiming(event, 'cache;desc=hit')
    const store = createRequestTimingStore()
    store.dbMs = 1.05
    store.stmts = 1
    requestTimingStorage.run(store, () => writeServerTiming(event))
    expect(timing(headers)).toMatch(/^cache;desc=hit, db;dur=1\.[01], stmts;desc="1", app;dur=/)
  })
})

describe('timePhase: named phases ride Server-Timing (#611)', () => {
  it('records each phase in order, with the statements settled inside it', async () => {
    const { event, headers } = fakeEvent()
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      await timePhase('auth', async () => {
        store.stmts += 2
      })
      const v = await timePhase('act-rows', async () => {
        store.stmts += 1
        return 42
      })
      expect(v).toBe(42)
      writeServerTiming(event)
    })
    expect(timing(headers)).toMatch(
      /^db;dur=0\.0, stmts;desc="3", app;dur=\d+\.\d, ph-auth;dur=\d+\.\d;desc="2", ph-act-rows;dur=\d+\.\d;desc="1"$/,
    )
  })

  it('records a phase that throws, and rethrows', async () => {
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      await expect(timePhase('act-rank', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    })
    expect(store.phases?.map((p) => p.name)).toEqual(['act-rank'])
  })

  it('with no store it is a plain call and records nothing', async () => {
    expect(await timePhase('auth', async () => 'ok')).toBe('ok')
  })
})

describe('noteTiming: which branch a request took (issue 751)', () => {
  it('writes each label after the phases, as name;desc="label"', async () => {
    const { event, headers } = fakeEvent()
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      await timePhase('home-gate', async () => {
        noteTiming('gate-coverage', 'open')
        noteTiming('gate-0', 'stale-tail')
      })
      writeServerTiming(event)
    })
    expect(timing(headers)).toMatch(
      /, ph-home-gate;dur=\d+\.\d;desc="0", gate-coverage;desc="open", gate-0;desc="stale-tail"$/,
    )
  })

  it('drops anything that is not a fixed word, so no data can reach the header', async () => {
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      noteTiming('gate-0', '2026-11-21 alice@example.com')
      noteTiming('gate 0', 'open')
      noteTiming('gate-1', 'open"; x')
    })
    expect(store.notes).toBeUndefined()
  })

  it('with no store it does nothing', () => {
    expect(() => noteTiming('gate-0', 'open')).not.toThrow()
  })
})

describe('read labels and timings: which read of a batch took the time (issue 762)', () => {
  it('labels each read by its phase and its order there, other outside any phase', async () => {
    const store = createRequestTimingStore()
    const labels: Array<string | undefined> = []
    await requestTimingStorage.run(store, async () => {
      labels.push(nextReadLabel())
      await timePhase('u-wave1', async () => {
        labels.push(nextReadLabel(), nextReadLabel())
        await Promise.resolve()
        labels.push(nextReadLabel())
      })
      await Promise.all([
        timePhase('u-claude', async () => {
          await Promise.resolve()
          labels.push(nextReadLabel())
        }),
        timePhase('u-daily', async () => {
          labels.push(nextReadLabel())
        }),
      ])
      labels.push(nextReadLabel())
    })
    expect(labels).toEqual(['other-1', 'u-wave1-1', 'u-wave1-2', 'u-wave1-3', 'u-daily-1', 'u-claude-1', 'other-2'])
  })

  it('writes each read last, as rd-<label>;dur=<ms>', async () => {
    const { event, headers } = fakeEvent()
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      noteTiming('gate-coverage', 'open')
      recordReadTiming('u-wave1-1', 12.34)
      recordReadTiming('u-claude-2', 401)
      writeServerTiming(event)
    })
    expect(timing(headers)).toMatch(/, gate-coverage;desc="open", rd-u-wave1-1;dur=12\.3, rd-u-claude-2;dur=401\.0$/)
  })

  it('drops a label that is not a fixed word and a time that is not a number', async () => {
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      recordReadTiming('u-wave1 1', 3)
      recordReadTiming('u-wave1-1"; x', 3)
      recordReadTiming('u-wave1-1', Number.NaN)
    })
    expect(store.reads).toBeUndefined()
  })

  it('writes each batched wave after the reads: its wall time, its SQL time and how many reads it carried', async () => {
    const { event, headers } = fakeEvent()
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      recordReadTiming('u-wave1-1', 12.34)
      recordWaveTiming(80.04, 61.26, 3)
      recordWaveTiming(5, 4, 1)
      recordWaveTiming(Number.NaN, 1, 1)
      recordWaveTiming(1, 1, 1.5)
      writeServerTiming(event)
    })
    expect(timing(headers)).toMatch(/, rd-u-wave1-1;dur=12\.3, wv-1;dur=80\.0;desc="sql 61\.3 n3", wv-2;dur=5\.0;desc="sql 4\.0 n1"$/)
  })

  it('adds a read\'s result size, and a wave\'s parse time and size, when they were measured', async () => {
    const { event, headers } = fakeEvent()
    const store = createRequestTimingStore()
    await requestTimingStorage.run(store, async () => {
      recordReadTiming('u-wave1-1', 12.34, 2048)
      recordReadTiming('u-wave1-2', 1, Number.NaN)
      recordWaveTiming(80.04, 61.26, 2, { parseMs: 3.21, bytes: 153_600 })
      recordWaveTiming(5, 4, 1, { parseMs: Number.NaN, bytes: 1 })
      writeServerTiming(event)
    })
    expect(timing(headers)).toMatch(
      /, rd-u-wave1-1;dur=12\.3;desc="kb 2\.0", rd-u-wave1-2;dur=1\.0, wv-1;dur=80\.0;desc="sql 61\.3 parse 3\.2 kb 150\.0 n2", wv-2;dur=5\.0;desc="sql 4\.0 n1"$/,
    )
  })

  it('with no store there is no label and nothing is recorded', () => {
    expect(nextReadLabel()).toBeUndefined()
    expect(() => recordReadTiming('u-wave1-1', 3)).not.toThrow()
  })
})

describe('withReportCache — cache;desc rides Server-Timing (§O1)', () => {
  beforeEach(() => {
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
  })

  it('miss on the cold call, hit on the warm one', async () => {
    const cold = fakeEvent()
    const compute = async () => ({ n: 1 })
    await withReportCache(cold.event, ['st-k'], compute)
    expect(timing(cold.headers)).toBe('cache;desc=miss')

    const warm = fakeEvent()
    await withReportCache(warm.event, ['st-k'], compute)
    expect(timing(warm.headers)).toBe('cache;desc=hit')
  })

  it('a concurrent identical request joins the leader (single-flight, D6)', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const compute = async () => {
      await gate
      return { n: 1 }
    }
    const a = fakeEvent()
    const b = fakeEvent()
    const pa = withReportCache(a.event, ['st-join'], compute)
    const pb = withReportCache(b.event, ['st-join'], compute)
    release()
    await Promise.all([pa, pb])
    const marks = [timing(a.headers), timing(b.headers)].sort()
    expect(marks).toEqual(['cache;desc=join', 'cache;desc=miss'])
  })

  it('disabled cache (TTL 0) emits no marker — pure passthrough unchanged', async () => {
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '0'
    const { event, headers } = fakeEvent()
    await withReportCache(event, ['st-off'], async () => 1)
    expect(timing(headers)).toBeUndefined()
  })

  it('NUXT_SERVER_TIMING=off suppresses the marker but not the cache itself', async () => {
    process.env.NUXT_SERVER_TIMING = 'off'
    let n = 0
    const compute = async () => ++n
    const cold = fakeEvent()
    await withReportCache(cold.event, ['st-quiet'], compute)
    const warm = fakeEvent()
    const second = await withReportCache(warm.event, ['st-quiet'], compute)
    expect(second).toBe(1)
    expect(timing(cold.headers)).toBeUndefined()
    expect(timing(warm.headers)).toBeUndefined()
  })
})

describe('page documents: Server-Timing on the server-rendered page', () => {
  const UUID = '9a1e0000-0000-4000-8000-000000000001'

  it('binds a page store for a document path, and none for a build asset', async () => {
    let seen: RequestTimingStore | undefined
    await wrapAppHandlerWithTiming(() => {
      seen = requestTimingStorage.getStore()
    })(fakeEvent('/usage').event)
    expect(seen?.fetches).toEqual([])
    let file: unknown = 'sentinel'
    await wrapAppHandlerWithTiming(() => {
      file = requestTimingStorage.getStore()
    })(fakeEvent('/_nuxt/entry.js').event)
    expect(file).toBeUndefined()
  })

  it('an /api call made during the render lands on the page store; its db time stays its own', async () => {
    const page = fakeEvent('/usage')
    const store = (await wrapAppHandlerWithTiming(async (event) => {
      const api = fakeEvent('/api/v1/me/usage')
      await wrapAppHandlerWithTiming(async (inner) => {
        ;(inner.context as Record<string, unknown>).matchedRoute = { path: '/api/v1/me/usage' }
        requestTimingStorage.getStore()!.dbMs += 7
      })(api.event)
      return (event.context as Record<string, unknown>).__requestTiming
    })(page.event)) as RequestTimingStore
    expect(store.dbMs).toBe(0)
    expect(store.fetches).toMatchObject([{ name: 'ssr-me-usage', dbMs: 7 }])
  })

  it('a read that fails is still timed, and its failure reaches the caller unchanged', async () => {
    const store = (await wrapAppHandlerWithTiming(async (event) => {
      const api = fakeEvent('/api/v1/me/home')
      ;(api.event.context as Record<string, unknown>).matchedRoute = { path: '/api/v1/me/home' }
      await expect(
        wrapAppHandlerWithTiming(async () => {
          throw new Error('boom')
        })(api.event),
      ).rejects.toThrow('boom')
      return (event.context as Record<string, unknown>).__requestTiming
    })(fakeEvent('/').event)) as RequestTimingStore
    expect(store.fetches?.map((f) => f.name)).toEqual(['ssr-me-home'])
  })

  it('an /api call outside any page records nothing anywhere', async () => {
    const api = fakeEvent('/api/v1/me/home')
    let inner: RequestTimingStore | undefined
    await wrapAppHandlerWithTiming(() => {
      inner = requestTimingStorage.getStore()
    })(api.event)
    expect(inner?.fetches).toBeUndefined()
  })

  it('writes the page header only once the renderer has started', async () => {
    const page = fakeEvent('/usage')
    await wrapAppHandlerWithTiming(() => {
      writeServerTiming(page.event)
    })(page.event)
    expect(timing(page.headers)).toBeUndefined()

    const rendered = fakeEvent('/usage')
    await wrapAppHandlerWithTiming((event) => {
      markDocumentRender(event)
      writeServerTiming(event)
    })(rendered.event)
    expect(timing(rendered.headers)).toMatch(/^db;dur=0\.0, stmts;desc="0", app;dur=\d+\.\d, render;dur=\d+\.\d$/)
  })

  it('a redirect the renderer answered with carries no page header', async () => {
    const page = fakeEvent('/usage')
    await wrapAppHandlerWithTiming((event) => {
      markDocumentRender(event)
      event.node.res.statusCode = 302
      writeServerTiming(event)
    })(page.event)
    expect(timing(page.headers)).toBeUndefined()
  })

  it('NUXT_SERVER_TIMING=off leaves the page bare', async () => {
    process.env.NUXT_SERVER_TIMING = 'off'
    const page = fakeEvent('/usage')
    await wrapAppHandlerWithTiming((event) => {
      markDocumentRender(event)
      writeServerTiming(event)
    })(page.event)
    expect(timing(page.headers)).toBeUndefined()
  })

  it('fails open: a header write that throws leaves the page to render without it', async () => {
    const page = fakeEvent('/usage')
    ;(page.event.node.res as unknown as { setHeader: () => never }).setHeader = () => {
      throw new Error('boom')
    }
    await expect(
      Promise.resolve(
        wrapAppHandlerWithTiming((event) => {
          markDocumentRender(event)
          writeServerTiming(event)
          return 'html'
        })(page.event),
      ),
    ).resolves.toBe('html')
  })

  it('through a real h3 app: each read is named by its route and timed; the reads keep their own header', async () => {
    const app = createApp({ onBeforeResponse: (event) => writeServerTiming(event) })
    const router = createRouter()
    const inner: Record<string, string | null> = {}
    router.get(
      '/api/v1/projects/:id',
      eventHandler(async () => {
        await new Promise((r) => setTimeout(r, 5))
        return { ok: true }
      }),
    )
    router.get('/api/v1/me/projects/:code', eventHandler(() => ({ ok: true })))
    router.get('/api/v1/me/home', eventHandler(() => ({ ok: true })))
    router.get(
      '/projects/:code',
      eventHandler(async (event) => {
        markDocumentRender(event)
        const [project, home] = await Promise.all([
          web(new Request(`http://local/api/v1/projects/${UUID}?email=alice@example.com`)),
          web(new Request('http://local/api/v1/me/home')),
          web(new Request('http://local/api/v1/me/projects/globex')),
        ])
        inner.project = project.headers.get('server-timing')
        inner.home = home.headers.get('server-timing')
        return '<html></html>'
      }),
    )
    app.use(router)
    app.handler = wrapAppHandlerWithTiming(app.handler) as typeof app.handler
    const web = toWebHandler(app)

    const res = await web(new Request('http://local/projects/globex?month=2026-12'))
    const header = res.headers.get('server-timing') ?? ''
    expect(header).toMatch(/^db;dur=\d+\.\d, stmts;desc="0", app;dur=\d+\.\d, render;dur=\d+\.\d, /)
    expect(header).toMatch(/ssr-projects-id;dur=\d+\.\d;desc="at \d+\.\d db 0\.0"/)
    expect(header).toMatch(/ssr-me-home;dur=\d+\.\d;desc="at \d+\.\d db 0\.0"/)
    expect(header).toMatch(/ssr-me-projects-id;dur=/)
    expect(header).not.toContain('globex')
    expect(header).not.toContain(UUID)
    expect(header).not.toContain('alice')
    expect(header).not.toContain('month')
    expect(inner.project).toMatch(/^db;dur=0\.0, stmts;desc="0", app;dur=\d+\.\d$/)
    expect(inner.home).toMatch(/^db;dur=0\.0, stmts;desc="0", app;dur=\d+\.\d$/)
  })
})
