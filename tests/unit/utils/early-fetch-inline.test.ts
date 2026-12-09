import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  CHROME_READS,
  HOME_READS,
  INLINE_READS_GLOBAL,
  adoptInlineRead,
  earlyFetch,
  earlyKey,
  inlineReadsScript,
  resetEarlyFetches,
  startEarlyFetchesFrom,
  type InlineRead,
} from '../../../app/utils/early-fetch'

const root = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(resolve(root, p), 'utf8')

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function runScript(code: string, fetchImpl: (url: string, init: RequestInit) => Promise<Response>) {
  const win: Record<string, unknown> = {}
  new Function('window', 'fetch', code)(win, fetchImpl)
  return win[INLINE_READS_GLOBAL] as Record<string, InlineRead>
}

describe('inlineReadsScript: the head script that starts the reads while the HTML is parsed', () => {
  it('writes nothing when there is nothing to read', () => {
    expect(inlineReadsScript([])).toBeNull()
  })

  it('asks for each read once, under its earlyKey, with the cookie and as JSON', () => {
    const reads = [...CHROME_READS, ...HOME_READS]
    const fetchImpl = vi.fn(async () => json({}))
    const started = runScript(inlineReadsScript(reads)!, fetchImpl)
    expect(Object.keys(started).sort()).toEqual(reads.map((r) => earlyKey(r.url, r.query)).sort())
    expect(fetchImpl).toHaveBeenCalledTimes(reads.length)
    expect(fetchImpl).toHaveBeenCalledWith('/api/v1/me/instances?limit=500&spend=none', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
  })

  it("puts an installer's base path in front of every read", () => {
    const fetchImpl = vi.fn(async () => json({}))
    runScript(inlineReadsScript([{ url: '/api/v1/meta/build' }], '/ts')!, fetchImpl)
    expect(fetchImpl).toHaveBeenCalledWith('/ts/api/v1/meta/build', expect.anything())
  })

  it('cannot close its own script tag, whatever a key holds (negative control)', () => {
    const code = inlineReadsScript([{ url: '/api/v1/x?q=</script><script>alert(1)</script>' }], '/</script><b>/')!
    expect(code.toLowerCase()).not.toContain('</')
    expect(code).toContain('\\u003c/script>')
    const fetchImpl = vi.fn(async () => json({}))
    runScript(code, fetchImpl)
    expect(fetchImpl.mock.calls[0]![0]).toMatch(/^\/<\/script><b>\/api\/v1\/x\?q=/)
  })

  it('does not leave a failed request unhandled', async () => {
    const started = runScript(inlineReadsScript([{ url: '/api/v1/meta/build' }])!, () => Promise.reject(new TypeError('offline')))
    await expect(started['/api/v1/meta/build']!.p).rejects.toThrow('offline')
  })
})

describe('adoptInlineRead: what the page receives from a head-script read', () => {
  const fetcher = vi.fn(async (url: string) => ({ from: 'fetch', url }))
  beforeEach(() => fetcher.mockClear())

  it('hands over a successful answer, parsed, without asking again', async () => {
    const adopted = adoptInlineRead({ url: '/api/v1/me/assignments' }, { at: 1, p: Promise.resolve(json({ items: [1] })) }, fetcher)
    await expect(adopted.promise).resolves.toEqual({ items: [1] })
    expect(adopted.at).toBe(1)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('asks again through $fetch on an error status, a 429 or a network failure', async () => {
    for (const p of [Promise.resolve(json({ e: 1 }, 404)), Promise.resolve(json({}, 429)), Promise.reject(new TypeError('offline'))]) {
      fetcher.mockClear()
      const adopted = adoptInlineRead({ url: '/api/v1/me/instances', query: { limit: 500 } }, { at: 1, p }, fetcher)
      await expect(adopted.promise).resolves.toEqual({ from: 'fetch', url: '/api/v1/me/instances' })
      expect(fetcher).toHaveBeenCalledWith('/api/v1/me/instances', { query: { limit: 500 } })
    }
  })

  it('treats an empty body as no data, as $fetch does', async () => {
    const adopted = adoptInlineRead({ url: '/api/v1/me/default-project' }, { at: 1, p: Promise.resolve(new Response(null, { status: 204 })) }, fetcher)
    await expect(adopted.promise).resolves.toBeUndefined()
  })
})

describe('startEarlyFetchesFrom: the plugin takes the head-script reads, and starts the rest', () => {
  beforeEach(() => resetEarlyFetches())
  afterEach(() => vi.unstubAllGlobals())

  it('takes a started read by key and starts only the ones the head script did not', async () => {
    const fetcher = vi.fn(async () => ({ from: 'plugin' }))
    vi.stubGlobal('$fetch', vi.fn(async () => ({ from: 'late' })))
    const inline = { '/api/v1/meta/build': { at: Date.now(), p: Promise.resolve(json({ from: 'head' })) } }
    startEarlyFetchesFrom([{ url: '/api/v1/meta/build' }, { url: '/api/v1/me/alert-counts' }], inline, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith('/api/v1/me/alert-counts', undefined)
    await expect(earlyFetch('/api/v1/meta/build')).resolves.toEqual({ from: 'head' })
    await expect(earlyFetch('/api/v1/me/alert-counts')).resolves.toEqual({ from: 'plugin' })
  })

  it('starts everything itself when there is no head script', () => {
    const fetcher = vi.fn(async () => ({}))
    startEarlyFetchesFrom(CHROME_READS, undefined, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(CHROME_READS.length)
  })
})

describe('the plugins wire it up', () => {
  it('the server writes the head script from the same read list the browser uses', () => {
    const server = read('app/plugins/early-fetch.server.ts')
    expect(server).toContain('earlyReadsFor(routePath(url.pathname, baseURL), session.value?.authenticated === true')
    expect(server).toContain('inlineReadsScript(reads, baseURL)')
    expect(server).toContain('if (nuxtApp.payload.error) return null')
    expect(server).toContain("tagPriority: 'low' as const")
  })

  it('the browser takes the head-script reads once and clears them', () => {
    const client = read('app/plugins/early-fetch.client.ts')
    expect(client).toContain('const inline = store[INLINE_READS_GLOBAL]')
    expect(client).toContain('store[INLINE_READS_GLOBAL] = undefined')
    expect(client).toContain('startEarlyFetchesFrom(earlyReadsFor(path, signedIn, { search: window.location.search, features: caps?.features ?? [] }), inline, fetcher)')
  })
})
