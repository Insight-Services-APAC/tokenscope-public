// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import BudgetSuggestion from '../../../app/components/projects/BudgetSuggestion.vue'

const REGION = '9a1e0000-0000-4000-8000-0000000000a1'

function stub(suggestion: unknown) {
  const f = vi.fn(async () => ({ suggestion }))
  vi.stubGlobal('$fetch', f)
  return f
}
const props = { type: 'billable', regionId: REGION, testid: 'hint' }

afterEach(() => vi.unstubAllGlobals())

describe('BudgetSuggestion', () => {
  it('is hidden when the server has no suggestion (fewer than three ended projects)', async () => {
    stub(null)
    const w = mount(BudgetSuggestion, { props })
    await flushPromises()
    expect(w.find('[data-testid="hint"]').exists()).toBe(false)
  })

  it('says how many projects and the range, and asks for the type and region', async () => {
    const f = stub({ count: 5, median_usd: '1250.00', min_usd: '800.00', max_usd: '2100.00' })
    const w = mount(BudgetSuggestion, { props })
    await flushPromises()
    expect(w.get('[data-testid="hint"]').text()).toContain(
      'Similar ended projects spent about $1,250 a month (5 projects, $800 to $2,100).',
    )
    expect(f).toHaveBeenCalledWith('/api/v1/pickers/suggested-budget', { query: { type: 'billable', region_id: REGION } })
  })

  it('emits the median only when Use this is pressed, never on its own', async () => {
    stub({ count: 3, median_usd: '1250.00', min_usd: '800.00', max_usd: '2100.00' })
    const w = mount(BudgetSuggestion, { props })
    await flushPromises()
    expect(w.emitted('use')).toBeUndefined()
    await w.get('[data-testid="hint-use"]').trigger('click')
    expect(w.emitted('use')).toEqual([['1250.00']])
  })

  it('asks again when the type changes, and hides a stale hint while it waits', async () => {
    const f = stub({ count: 3, median_usd: '10.00', min_usd: '5.00', max_usd: '20.00' })
    const w = mount(BudgetSuggestion, { props })
    await flushPromises()
    f.mockResolvedValueOnce({ suggestion: null })
    await w.setProps({ type: 'internal' })
    await flushPromises()
    expect(f).toHaveBeenCalledTimes(2)
    expect(w.find('[data-testid="hint"]').exists()).toBe(false)
  })
})
