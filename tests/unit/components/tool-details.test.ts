// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref, toValue } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ToolDetails from '../../../app/components/usage/ToolDetails.vue'

let reads: string[] = []

async function details(tool: 'claude' | 'm365-copilot', month = '2026-07') {
  reads = []
  vi.stubGlobal('useNuxtData', () => ({ data: ref(null) }))
  vi.stubGlobal('useLazyFetch', (url: string, opts?: { immediate?: boolean; query?: unknown }) => {
    if (opts?.immediate !== false) reads.push(url)
    void toValue(opts?.query)
    const body = url === '/api/v1/me/capabilities' ? { features: ['m365-copilot'] } : null
    return { data: ref(body), error: ref(null), status: ref('success'), refresh: vi.fn(async () => void reads.push(url)) }
  })
  const w = mount(ToolDetails, {
    props: { tool, month, currentMonth: '2026-07' },
    global: { stubs: { UiFetchErrorBanner: true, M365MyUsageCard: { template: '<div data-testid="m365-card" />', methods: { refresh: async () => {} } } } },
  })
  await flushPromises()
  return w
}

afterEach(() => vi.unstubAllGlobals())

describe('My usage: what a tool row opens', () => {
  it('reads that tool for the month shown, and the heavy usage read only when a part needs it', async () => {
    await details('claude')
    expect(reads).toContain('/api/v1/me/usage/tool')
    expect(reads).not.toContain('/api/v1/me/usage')
  })

  it('shows the Microsoft 365 card for that tool alone', async () => {
    expect((await details('claude')).find('[data-testid="m365-card"]').exists()).toBe(false)
    expect((await details('m365-copilot')).find('[data-testid="m365-card"]').exists()).toBe(true)
  })

  it('reads its parts again after a change', async () => {
    const w = await details('claude')
    reads = []
    await (w.vm as unknown as { refresh: () => Promise<unknown> }).refresh()
    expect(reads).toContain('/api/v1/me/usage/tool')
    expect(reads).not.toContain('/api/v1/me/ai-budget')
  })
})
