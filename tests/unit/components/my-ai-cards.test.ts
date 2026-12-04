// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, nextTick, ref } from 'vue'
import MyAiCards from '../../../app/components/ai-budget/MyAiCards.vue'
import { useMyAiBudget } from '../../../app/composables/useMyAiBudget'
import type { MyAiBudgetBody } from '../../../shared/usage/me-ai-budget'

let features: string[] | undefined
let body: MyAiBudgetBody | null
let fetchError: { statusCode: number } | null
let balance: unknown
let started: Array<{ url: string; query: unknown }>

const BODY: MyAiBudgetBody = {
  month: '2026-10',
  today: '2026-10-28',
  total_usd: '480.60',
  tools: [
    { tool: 'claude', spend_usd: '142.60' },
    { tool: 'github-copilot', spend_usd: '0.00', included_usd: null },
    { tool: 'm365-copilot', spend_usd: '338.00', credits: '33800' },
  ],
  where_it_went: [],
  window: { from: '2026-10-01', to: '2026-10-31', is_month: true, month: '2026-10' },
}
const QUOTA = { total_usd: '250.00', base_allowance_usd: '100.00', allocation_usd: '150.00' }

beforeEach(() => {
  features = ['ai-budget']
  body = BODY
  fetchError = null
  balance = null
  started = []
  vi.stubGlobal('useNuxtData', () => ({ data: ref(balance) }))
  vi.stubGlobal('useLazyFetch', (url: string, opts?: { immediate?: boolean; query?: unknown }) => {
    if (url === '/api/v1/me/capabilities') {
      return { data: ref(features ? { features } : null), error: ref(null), status: ref('success'), refresh: async () => {} }
    }
    const data = ref<unknown>(null)
    const error = ref<unknown>(null)
    const status = ref('idle')
    const run = async () => {
      const q = opts?.query
      started.push({ url, query: typeof q === 'function' ? (q as () => unknown)() : ((q as { value?: unknown } | undefined)?.value ?? q ?? null) })
      if (fetchError) error.value = fetchError
      else data.value = body
      status.value = fetchError ? 'error' : 'success'
    }
    if (opts?.immediate !== false) void run()
    return { data, error, status, refresh: run }
  })
})
afterEach(() => vi.unstubAllGlobals())

const stubs = { global: { stubs: { UiCard: { template: '<div><slot /></div>' }, EstimatedBadge: true, FetchErrorBanner: { props: ['error'], template: '<div data-testid="fetch-error-banner" role="alert" />' } } } }
const view = (over: Record<string, unknown> = {}) =>
  mount(MyAiCards, { ...stubs, props: { data: body, error: null, failed: false, loading: false, m365On: false, quota: QUOTA, ...over } })

describe('My usage: your AI, this month', () => {
  it('Claude: spend and what is left of the quota, under a This month label', () => {
    const w = view()
    expect(w.get('[data-testid="my-ai-this-month"]').text()).toBe('This month')
    expect(w.get('[data-testid="my-ai-spend-claude"]').text()).toBe('$142.60')
    expect(w.get('[data-testid="my-ai-left-claude"]').text()).toContain('$107.40 left')
    expect(w.get('[data-testid="my-ai-left-claude"]').text()).toContain('$250.00')
    expect(w.get('[data-testid="my-ai-card-claude"] [role="progressbar"]').attributes('aria-valuenow')).toBe('57')
    expect(w.find('[data-testid="my-ai-left-github-copilot"]').exists()).toBe(false)
    expect(w.find('[data-testid="my-ai-nolimit-github-copilot"]').exists()).toBe(true)
  })

  it('GitHub Copilot shows what is left only when the plan states an allowance', () => {
    const w = view({ data: { ...BODY, tools: [{ tool: 'github-copilot', spend_usd: '12.00', included_usd: '30.00' }] } })
    expect(w.get('[data-testid="my-ai-left-github-copilot"]').text()).toContain('$18.00 left')
  })

  it('no quota means spend only for Claude', () => {
    const w = view({ quota: null })
    expect(w.find('[data-testid="my-ai-left-claude"]').exists()).toBe(false)
    expect(w.find('[data-testid="my-ai-nolimit-claude"]').exists()).toBe(true)
  })

  it('Microsoft 365 Copilot appears only with the m365-copilot switch on', () => {
    expect(view().find('[data-testid="my-ai-card-m365-copilot"]').exists()).toBe(false)
    balance = {
      state: 'ok',
      readAt: '2026-10-28T00:00:00Z',
      resetsOn: '2026-11-01',
      limit: { value: 50000, consumed: 33800, remaining: 16200, serviceId: 'chat' },
      stopped: false,
      services: [{ serviceId: 'chat', limit: 50000, consumed: 33800, remaining: 16200, allowed: true }],
    }
    const card = view({ m365On: true }).get('[data-testid="my-ai-card-m365-copilot"]')
    expect(card.text()).toContain('$338.00')
    expect(card.get('[data-testid="my-ai-m365-limits"]').text()).toContain('16,200 credits left of 50,000 credits')
    expect(card.text()).toContain('1 Nov')
  })

  it('Microsoft credits with no price say not priced and keep the credits, never $0.00', () => {
    const data = { ...BODY, tools: [{ tool: 'm365-copilot', spend_usd: '0.00', credits: '120', unpriced_credits: '120', unpriced: true }] } as MyAiBudgetBody
    const w = view({ m365On: true, data })
    expect(w.get('[data-testid="my-ai-spend-m365-copilot"]').text()).toBe('Not priced')
    expect(w.get('[data-testid="my-ai-card-m365-copilot"]').text()).toContain('120 credits')
    expect(w.get('[data-testid="my-ai-card-m365-copilot"]').text()).not.toContain('$0.00')
    expect(w.get('[data-testid="my-ai-m365-unpriced"]').text()).toContain('120 credits not priced')
    expect(w.find('[data-testid="my-ai-total-incomplete"]').exists()).toBe(true)
  })

  it('a fraction of an unpriced credit still says not priced, never $0.00', () => {
    const data = { ...BODY, tools: [{ tool: 'm365-copilot', spend_usd: '0.00', credits: '0', unpriced_credits: '0', unpriced: true }] } as MyAiBudgetBody
    const w = view({ m365On: true, data })
    expect(w.get('[data-testid="my-ai-spend-m365-copilot"]').text()).toBe('Not priced')
    expect(w.get('[data-testid="my-ai-m365-unpriced"]').text()).toContain('not priced')
    expect(w.find('[data-testid="my-ai-total-incomplete"]').exists()).toBe(true)
  })

  it('Microsoft limit unreadable: spend stays, the reason is stated', () => {
    balance = { state: 'denied', readAt: '2026-10-28T00:00:00Z' }
    const w = view({ m365On: true })
    expect(w.get('[data-testid="my-ai-spend-m365-copilot"]').text()).toBe('$338.00')
    expect(w.get('[data-testid="my-ai-m365-note"]').text()).toContain("can't be shown")
  })

  it('empty, loading and error states', () => {
    expect(view({ data: { ...BODY, tools: [], total_usd: '0.00' } }).get('[data-testid="my-ai-empty"]').text()).toContain('No AI usage recorded')
    expect(view({ data: null, loading: true }).find('[data-testid="my-ai-loading"]').exists()).toBe(true)
    expect(view({ data: null, failed: true, error: { statusCode: 500 } }).find('[data-testid="fetch-error-banner"]').exists()).toBe(true)
  })

  it('names the UTC month of the figures', () => {
    expect(view().text()).toContain('Oct 2026, UTC days')
  })
})

describe('useMyAiBudget', () => {
  const Host = defineComponent({
    props: { range: { type: Object, default: () => ({}) } },
    setup(props) {
      const ai = useMyAiBudget(() => props.range as Record<string, string>)
      return () => String(ai.on.value)
    },
  })

  it('with the switch off it makes no request, also when the range changes', async () => {
    features = ['m365-copilot']
    const w = mount(Host)
    await flushPromises()
    await w.setProps({ range: { month: '2026-09' } })
    await flushPromises()
    expect(started).toEqual([])
    expect(w.text()).toBe('false')
  })

  it('reads once with the switch on, and again with the selected range when it changes', async () => {
    const w = mount(Host, { props: { range: { month: '2026-09' } } })
    await flushPromises()
    expect(started.map((s) => s.url)).toEqual(['/api/v1/me/ai-budget'])
    await w.setProps({ range: { from: '2026-09-02', to: '2026-09-09' } })
    await nextTick()
    await flushPromises()
    expect(started).toHaveLength(2)
    expect(started[1]!.query).toEqual({ from: '2026-09-02', to: '2026-09-09' })
  })

  it('a 404 from the route reads as absent', async () => {
    fetchError = { statusCode: 404 }
    const w = mount(Host)
    await flushPromises()
    expect(w.text()).toBe('false')
  })
})
