// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import SetBudgetsEditor from '../../../app/components/ai-budget/SetBudgetsEditor.vue'

const BODY = {
  year: 2026,
  default_year: 2026,
  can_set_company: true,
  tool_options: [{ key: 'anthropic', label: 'Claude' }],
  company: { months: Array.from({ length: 12 }, () => null), total: '0.00' },
  tools: [],
  units: [],
}

describe('SetBudgetsEditor: the first render is the skeleton, whatever the fetch status is', () => {
  beforeEach(() => {
    vi.stubGlobal('useLazyFetch', () => ({
      data: ref(BODY),
      error: ref(null),
      status: ref('success'),
      refresh: vi.fn(),
    }))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('shows the skeleton on the first render, then the rows after mount', async () => {
    const w = mount(SetBudgetsEditor, { global: { stubs: { NuxtLink: true } } })
    expect(w.find('[data-testid="sbe-loading"]').exists()).toBe(true)
    expect(w.find('[data-testid="sbe-row-company"]').exists()).toBe(false)
    await nextTick()
    expect(w.find('[data-testid="sbe-loading"]').exists()).toBe(false)
    expect(w.find('[data-testid="sbe-row-company"]').exists()).toBe(true)
  })
})
