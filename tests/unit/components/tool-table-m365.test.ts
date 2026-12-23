// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref, toValue } from 'vue'
import ToolTable from '../../../app/components/usage/ToolTable.vue'

const M365 = { today: '2026-07-14', coverage: 'per-person', window: { from: '2026-07-01', to: '2026-07-31' }, credits: 1300, usd: 13, unpricedMonths: [], days: [], sessions: [], sessionCount: 0 }
let m365: Record<string, unknown>
let balance: Record<string, unknown>
let features: string[]
let reads: string[]
let asked: Array<Record<string, string | undefined>>

beforeEach(() => {
  m365 = { ...M365 }
  balance = { state: 'none' }
  features = ['m365-copilot']
  reads = []
  asked = []
  vi.stubGlobal('useNuxtData', () => ({ data: ref(null) }))
  vi.stubGlobal('useLazyFetch', (url: string, opts?: { immediate?: boolean; query?: unknown }) => {
    const bodies: Record<string, unknown> = {
      '/api/v1/me/capabilities': { features },
      '/api/v1/me/m365': m365,
      '/api/v1/me/m365/balance': balance,
      '/api/v1/me/usage/tool': { tool: 'm365-copilot', usd: '13.00', active_days: 1, sessions: null, median_usd: null, models: [], days: [] },
    }
    const now = opts?.immediate !== false
    const data = ref<unknown>(now ? bodies[url] : null)
    const status = ref(now ? 'success' : 'idle')
    const refresh = async () => {
      reads.push(url)
      if (url === '/api/v1/me/m365') asked.push({ ...(toValue(opts?.query) as Record<string, string | undefined>) })
      data.value = bodies[url]
      status.value = 'success'
    }
    return { data, error: ref(null), status, refresh }
  })
})
afterEach(() => vi.unstubAllGlobals())

const m365Row = { tool: 'm365-copilot', usd: '13.00', active_days: 1, credits: 1300 }
async function table(tools: unknown[] = [m365Row]) {
  const w = mount(ToolTable, {
    props: { usage: { by_tool: { total_usd: '13.00', tools } } as never, ai: null, aiOn: false, usageLens: true },
    global: { stubs: { UiCard: { template: '<div><slot /></div>' }, UiButton: true, UiFetchErrorBanner: true, NuxtLink: true, ChartsViewSwitch: true, InfoDot: true } },
  })
  await flushPromises()
  return w
}
const refresh = (w: Awaited<ReturnType<typeof table>>) => (w.vm as unknown as { refresh: () => Promise<unknown> }).refresh()

describe('My usage: the Microsoft 365 row', () => {
  it('refreshes after a tag while its row is open: the row, its card and its opened detail all read again', async () => {
    const w = await table()
    await w.get('[data-testid="tool-toggle-m365-copilot"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="m365-my-usage-card"]').exists()).toBe(true)
    reads = []
    await expect(refresh(w)).resolves.toBeDefined()
    expect(reads.filter((u) => u === '/api/v1/me/m365')).toHaveLength(2)
    expect(reads).toContain('/api/v1/me/usage/tool')
  })

  it('refreshes with every row closed, and again after the open row is closed', async () => {
    const w = await table()
    await expect(refresh(w)).resolves.toBeDefined()
    const toggle = w.get('[data-testid="tool-toggle-m365-copilot"]')
    await toggle.trigger('click')
    await toggle.trigger('click')
    reads = []
    await expect(refresh(w)).resolves.toBeDefined()
    expect(reads.filter((u) => u === '/api/v1/me/m365')).toHaveLength(1)
  })

  it('a newly picked month is read only when its rows have arrived, by the row and its open card alike', async () => {
    const w = await table()
    await w.get('[data-testid="tool-toggle-m365-copilot"]').trigger('click')
    await flushPromises()
    asked = []
    await w.setProps({ month: '2026-06' })
    await flushPromises()
    expect(asked).toEqual([])
    await w.setProps({ usage: { by_tool: { total_usd: '9.00', tools: [{ ...m365Row, usd: '9.00' }] } } as never })
    await flushPromises()
    expect(asked.map((q) => q.month)).toEqual(['2026-06', '2026-06'])
    await w.setProps({ usage: { by_tool: { total_usd: '9.00', tools: [{ ...m365Row, usd: '9.00' }] } } as never })
    await flushPromises()
    expect(asked).toHaveLength(2)
  })

  it('credits with no price name the month and stay in credits, never $0.00', async () => {
    m365 = { ...M365, usd: null, unpricedMonths: ['2026-07'] }
    const w = await table([{ ...m365Row, usd: '0.00', at_least_usd: '0.00', unpriced_credits: 1300 }])
    expect(w.get('[data-testid="tool-amount"]').text()).toContain('1,300 credits')
    expect(w.get('[data-testid="m365-unpriced-note"]').text()).toContain('No credit price is set for 2026-07 yet')
    expect(w.text()).not.toContain('$0.00')
  })

  it('credits with no price on a project never mark the Codex row', async () => {
    const w = mount(ToolTable, {
      props: {
        usage: {
          codex: { tokens: 10, estimated_usd: '3.00', pricing: 'estimated' },
          by_tool: { total_usd: '3.00', tools: [{ tool: 'codex', usd: '3.00', active_days: 1 }, { ...m365Row, usd: '0.00', at_least_usd: '0.00', unpriced_credits: 1300 }] },
          where_it_went: { untagged_at_least_usd: '0.00', rows: [{ mine_usd: '3.00', mine_at_least_usd: '3.00' }] },
        } as never,
        ai: null, aiOn: false, usageLens: true,
      },
      global: { stubs: { UiCard: { template: '<div><slot /></div>' }, NuxtLink: true, InfoDot: true } },
    })
    await flushPromises()
    expect(w.get('[data-testid="tool-row-codex"] [data-testid="tool-amount"]').text()).toBe('$3.00')
    expect(w.find('[data-testid="codex-unpriced-note"]').exists()).toBe(false)
  })

  it('says why its limit is not shown when it cannot be read', async () => {
    balance = { state: 'denied', readAt: '2026-07-14T00:00:00Z' }
    const w = await table()
    await w.get('[data-testid="tool-toggle-m365-copilot"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="m365-my-limit"]').text()).toContain("Your limit can't be shown")
  })

  it('makes no Microsoft read and shows no Microsoft row while the preview is off', async () => {
    features = []
    const w = await table([{ tool: 'claude', usd: '1.00', active_days: 1 }])
    expect(reads.filter((u) => u.includes('/m365'))).toEqual([])
    expect(w.find('[data-testid="tool-row-m365-copilot"]').exists()).toBe(false)
  })
})
