// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RATE_REFRESH_URL,
  fetchListPrices,
  perMillionTokens,
  RateRefreshError,
  rateRefreshOn,
  readPriceFile,
} from '../../../server/rate-refresh/source'
import { runRateRefresh } from '../../../server/workers/rate-refresh'
import { claude, copilot, openai, priceFile } from '../../fixtures/rate-refresh/price-file'

const CLAUDE_SCOPE = 'anthropic:claude-code'
const CODEX_SCOPE = 'openai:codex'
const COPILOT_SCOPE = 'github:copilot-cli'
const of = (file: unknown, scope: string, model: string) =>
  Object.fromEntries(readPriceFile(file).filter((p) => p.scope === scope && p.model === model).map((p) => [p.unit, p.cost]))

const reason = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === 'function' ? p() : p)
  } catch (err) {
    if (err instanceof RateRefreshError) return err.reason
    throw err
  }
  return 'none'
}

describe('US dollars per token to per 1M tokens', () => {
  it.each([
    [2e-7, '0.2'],
    [3e-6, '3'],
    [1.25e-7, '0.125'],
    [0.00000015, '0.15'],
    [7e-8, '0.07'],
    [0.000025, '25'],
    [(0.1 + 0.2) / 1_000_000, '0.3'],
    [1.23456789012e-6, '1.23456789'],
    [0.01, '10000'],
    [0, '0'],
    [-0, '0'],
    [-3e-6, '-3'],
    [1e-300, '0'],
  ])('%s is exactly %s', (perToken, expected) => {
    expect(perMillionTokens(perToken)).toBe(expected)
  })

  it.each([0.0100001, 1, 1e21, -1, Number.POSITIVE_INFINITY, Number.NaN])('%s is no price', (n) => {
    expect(perMillionTokens(n)).toBeNull()
  })
})

describe('the price file', () => {
  it('gives each tool its own models, by id, with the four units', () => {
    const prices = readPriceFile(priceFile())
    expect([...new Set(prices.map((p) => `${p.scope} ${p.model}`))].sort()).toEqual([
      `${CLAUDE_SCOPE} claude-haiku-5-5`,
      `${CLAUDE_SCOPE} claude-opus-5-5`,
      `${COPILOT_SCOPE} claude-opus-5.5`,
      `${CODEX_SCOPE} gpt-6.1-codex`,
    ].sort())
    expect(of(priceFile(), CLAUDE_SCOPE, 'claude-opus-5-5')).toEqual({ input: '4', output: '20', 'cache-read': '0.2', 'cache-write': '5' })
    expect(of(priceFile(), CODEX_SCOPE, 'gpt-6.1-codex')).toEqual({ input: '1.25', output: '10', 'cache-read': '0.125' })
  })

  it('takes the base price of a model priced by prompt length', () => {
    expect(of(priceFile(), CLAUDE_SCOPE, 'claude-haiku-5-5')).toEqual({ input: '0.1', output: '0.5', 'cache-read': '0.01', 'cache-write': '0.125' })
  })

  it('passes a zero or negative price on, so it is held and not lost', () => {
    const f = priceFile({ 'claude-odd-1': claude(0, -1e-6) })
    expect(of(f, CLAUDE_SCOPE, 'claude-odd-1')).toEqual({ input: '0', output: '-1' })
  })

  it.each([
    ['a missing input price', claude(undefined, 2e-5)],
    ['a missing output price', claude(4e-6, undefined)],
    ['a string price', claude('4e-6', 2e-5)],
    ['a huge price', claude(4, 2e-5)],
    ['a null price', claude(null, 2e-5)],
    ['one bad cache price', claude(4e-6, 2e-5, 'free')],
    ['an entry that is not an object', 'claude'],
    ['an entry that is null', null],
  ])('%s gives that model no price at all, and the rest still reads', (_name, entry) => {
    const f = priceFile({ 'claude-opus-5-5': entry })
    expect(of(f, CLAUDE_SCOPE, 'claude-opus-5-5')).toEqual({})
    expect(of(f, CLAUDE_SCOPE, 'claude-haiku-5-5').input).toBe('0.1')
  })

  it('ignores an id outside the plain characters a model id has', () => {
    const f = priceFile({ 'claude-<script>': claude(4e-6, 2e-5), 'claude-a\nb': claude(4e-6, 2e-5) })
    expect(readPriceFile(f)).toHaveLength(readPriceFile(priceFile()).length)
  })

  it('reads a file that lists Copilot models with no price: no Copilot line, not a failure', () => {
    const f = priceFile({ 'github_copilot/claude-opus-5.5': copilot(undefined, undefined) })
    expect(readPriceFile(f).filter((p) => p.scope === COPILOT_SCOPE)).toEqual([])
  })

  const many = Object.fromEntries(Array.from({ length: 401 }, (_, i) => [`gpt-${i}`, openai(1e-6, 1e-5)]))
  it.each([
    ['null', null],
    ['an array', [priceFile()]],
    ['a string', 'prices'],
    ['an empty object', {}],
    ['no Claude model', { 'gpt-6.1-codex': openai(1e-6, 1e-5) }],
    ['no OpenAI model', { 'claude-opus-5-5': claude(4e-6, 2e-5) }],
    ['more models than any provider has', priceFile(many)],
  ])('%s fails validation as a whole', async (_name, file) => {
    expect(await reason(() => readPriceFile(file))).toBe('invalid')
  })
})

describe('the outbound read', () => {
  afterEach(() => vi.unstubAllGlobals())
  const answer = (res: () => Response) => {
    const f = vi.fn(async (_url: string, _init: RequestInit) => res())
    vi.stubGlobal('fetch', f)
    return f
  }

  it('asks the default address without following redirects, and reads the file', async () => {
    const f = answer(() => new Response(JSON.stringify(priceFile())))
    expect((await fetchListPrices({})).length).toBeGreaterThan(0)
    expect(f).toHaveBeenCalledTimes(1)
    expect(f.mock.calls[0]![0]).toBe(DEFAULT_RATE_REFRESH_URL)
    expect(f.mock.calls[0]![1]).toMatchObject({ redirect: 'manual', signal: expect.any(AbortSignal) })
  })

  it.each([
    ['plain http', 'http://prices.example.test/p.json'],
    ['another protocol', 'file:///etc/hosts'],
    ['credentials', 'https://user:pw@prices.example.test/p.json'],
    ['a query', 'https://prices.example.test/p.json?sig=x'],
    ['not an address', 'price-host'],
  ])('refuses an address with %s before any request, without repeating the address', async (_name, url) => {
    const f = answer(() => new Response('{}'))
    const err = await fetchListPrices({ NUXT_RATE_REFRESH_URL: url }).catch((e: unknown) => e as RateRefreshError)
    expect(err).toMatchObject({ reason: 'unreachable' })
    expect((err as Error).message).not.toContain(url)
    expect(f).not.toHaveBeenCalled()
  })

  it.each([
    ['a redirect', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test/' } }), 'unreachable'],
    ['a 404', () => new Response('gone', { status: 404 }), 'unreachable'],
    ['a page that is not JSON', () => new Response('<html>secret words</html>'), 'unreadable'],
    ['a cut-off file', () => new Response(JSON.stringify(priceFile()).slice(0, -5)), 'unreadable'],
    ['an empty body', () => new Response(''), 'unreadable'],
    ['a declared size over the cap', () => new Response('{}', { headers: { 'content-length': '99999999' } }), 'unreadable'],
    ['a body over the cap with no declared size', () => new Response('x'.repeat(10 * 1024 * 1024 + 1)), 'unreadable'],
    ['valid JSON that is not a price file', () => new Response('{"message":"secret words"}'), 'invalid'],
  ])('%s fails with a fixed reason and never the answer itself', async (_name, res, expected) => {
    const f = answer(res)
    const err = await fetchListPrices({}).catch((e: unknown) => e as RateRefreshError)
    expect(err).toMatchObject({ name: 'RateRefreshError', reason: expected })
    expect((err as Error).message).not.toMatch(/secret|elsewhere/)
    expect((err as Error).message).toMatch(/^Rate refresh failed: .+\. The prices already on the cards stay in force\.$/)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    [' True ', true],
    ['false', false],
    ['off', false],
    ['0', false],
    ['no', false],
  ])('NUXT_RATE_REFRESH_ENABLED=%s means on: %s', (value, on) => {
    expect(rateRefreshOn({ NUXT_RATE_REFRESH_ENABLED: value })).toBe(on)
  })

  it('turned off, the worker makes no request and touches no table', async () => {
    const f = answer(() => new Response('{}'))
    const db = new Proxy({}, { get: () => { throw new Error('database touched') } })
    expect(await runRateRefresh(db as never, { env: { NUXT_RATE_REFRESH_ENABLED: 'false' } })).toEqual({ skipped: 'off' })
    expect(f).not.toHaveBeenCalled()
  })
})
