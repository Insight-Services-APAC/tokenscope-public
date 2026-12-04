// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { $fetch as ofetch } from 'ofetch'

vi.mock('#imports', async () => {
  const { ref } = await import('vue')
  const store = new Map<string, unknown>()
  return {
    useState: <T>(key: string, init: () => T) => {
      if (!store.has(key)) store.set(key, ref(init()))
      return store.get(key)
    },
  }
})

vi.stubGlobal('defineNuxtPlugin', (p: unknown) => p)

const { retryAfterSeconds, useRateLimitNotice } = await import('../../../app/composables/useRateLimitNotice')
const RateLimitNotice = (await import('../../../app/components/ui/RateLimitNotice.vue')).default
const pluginModule = await import('../../../app/plugins/rate-limit-notice.client')
const plugin = pluginModule.default as unknown as { setup: () => void }

describe('retryAfterSeconds', () => {
  it('reads whole seconds and rounds a fraction up', () => {
    expect(retryAfterSeconds('42')).toBe(42)
    expect(retryAfterSeconds('1.2')).toBe(2)
    expect(retryAfterSeconds('3600')).toBe(3600)
  })
  it('reports no wait when the header is missing or not a positive number, rather than guessing one', () => {
    for (const v of [null, undefined, '', '0', '-5', 'Fri, 27 Nov 2026 10:00:00 GMT']) expect(retryAfterSeconds(v)).toBeNull()
  })
})

describe('isOwnOrigin', () => {
  it('counts only our own origin (or an opaque empty url) as ours', () => {
    expect(pluginModule.isOwnOrigin('https://ts.example/api/v1/me', 'https://ts.example')).toBe(true)
    expect(pluginModule.isOwnOrigin('', 'https://ts.example')).toBe(true)
    expect(pluginModule.isOwnOrigin('https://other.example/x', 'https://ts.example')).toBe(false)
  })
})

describe('the plugin sees every browser request', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
    useRateLimitNotice().dismiss()
  })

  it('a $fetch client built BEFORE the plugin ran (as Nuxt builds its own) still raises the notice on 429', async () => {
    const early = ofetch.create({ baseURL: window.location.origin })
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 429, headers: { 'retry-after': '45' } })) as typeof fetch
    plugin.setup()
    await expect(early('/api/v1/ai-budget/summary')).rejects.toThrow()
    expect(useRateLimitNotice().state.value).toEqual({ waitSeconds: 45, waitOver: false })
  })

  it('other statuses pass through untouched and raise nothing', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{"ok":1}', { status: 200 })) as typeof fetch
    plugin.setup()
    const res = await globalThis.fetch('/api/v1/me')
    expect(await res.json()).toEqual({ ok: 1 })
    expect(useRateLimitNotice().state.value).toBeNull()
  })
})

describe('rate limit notice', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useRateLimitNotice().dismiss()
  })
  afterEach(() => vi.useRealTimers())

  it('keeps an empty live region in the page until a request is throttled', () => {
    const w = mount(RateLimitNotice)
    expect(w.find('[data-testid="rate-limit-region"]').attributes('role')).toBe('status')
    expect(w.find('[data-testid="rate-limit-notice"]').exists()).toBe(false)
  })

  it('says what happened and how long to wait, then that a reload is fine, and stays until dismissed', async () => {
    const w = mount(RateLimitNotice)
    useRateLimitNotice().show(30)
    await w.vm.$nextTick()
    expect(w.text()).toContain('paused your requests')
    expect(w.text()).toContain('Wait about 30 seconds, then reload the page.')
    vi.advanceTimersByTime(30_000)
    await w.vm.$nextTick()
    expect(w.find('[data-testid="rate-limit-notice"]').exists()).toBe(true)
    expect(w.text()).toContain('You can reload the page now.')
    await w.find('[data-testid="rate-limit-notice-dismiss"]').trigger('click')
    expect(w.find('[data-testid="rate-limit-notice"]').exists()).toBe(false)
  })

  it('a later throttle starts the wait again', async () => {
    const w = mount(RateLimitNotice)
    useRateLimitNotice().show(30)
    vi.advanceTimersByTime(20_000)
    useRateLimitNotice().show(90)
    vi.advanceTimersByTime(30_000)
    await w.vm.$nextTick()
    expect(w.text()).toContain('Wait about 90 seconds')
  })

  it('with no known wait it names no time and never says a reload is fine yet', async () => {
    const w = mount(RateLimitNotice)
    useRateLimitNotice().show(30)
    useRateLimitNotice().show(null)
    await w.vm.$nextTick()
    expect(w.text()).toContain('Wait a while, then reload the page.')
    expect(w.text()).not.toMatch(/\d+ seconds|minute/)
    vi.advanceTimersByTime(3_600_000)
    await w.vm.$nextTick()
    expect(w.text()).not.toContain('You can reload the page now.')
  })
})
