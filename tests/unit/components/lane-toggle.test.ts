// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import LaneToggle from '../../../app/components/reporting/LaneToggle.vue'
import { PERSONAL_LENS_COPY } from '../../../shared/usage/lens'

function stubReportState(initial: 'usage' | 'chargeback' = 'usage') {
  const lane = ref(initial)
  vi.stubGlobal('useReportState', () => ({ lane }))
  return lane
}

afterEach(() => vi.unstubAllGlobals())

describe('LaneToggle — uncontrolled (the reporting scopes)', () => {
  it('reflects and writes the report URL lane', async () => {
    const lane = stubReportState('usage')
    const w = mount(LaneToggle)
    expect(w.find('[data-testid="lane-usage"]').attributes('aria-pressed')).toBe('true')
    await w.find('[data-testid="lane-chargeback"]').trigger('click')
    expect(lane.value).toBe('chargeback')
    expect(w.emitted('update:modelValue')).toBeUndefined()
  })

  it('shows the reporting-area caption by default', () => {
    stubReportState()
    const w = mount(LaneToggle)
    expect(w.find('[data-testid="lane-caption"]').text()).toContain('Provider usage truth')
  })
})

describe('LaneToggle — controlled (the personal surfaces)', () => {
  it('reflects the bound value, not the report URL', () => {
    stubReportState('usage')
    const w = mount(LaneToggle, { props: { modelValue: 'chargeback' } })
    expect(w.find('[data-testid="lane-chargeback"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="lane-usage"]').attributes('aria-pressed')).toBe('false')
  })

  it('emits instead of writing the report URL — the page owns the value', async () => {
    const lane = stubReportState('usage')
    const w = mount(LaneToggle, { props: { modelValue: 'usage' } })
    await w.find('[data-testid="lane-chargeback"]').trigger('click')
    expect(w.emitted('update:modelValue')).toEqual([['chargeback']])
    expect(lane.value).toBe('usage')
  })

  it('renders the caption it is given — the surfaces answer `usage` from different sources', async () => {
    stubReportState()
    const captions = {
      usage: PERSONAL_LENS_COPY.usage.caption,
      chargeback: PERSONAL_LENS_COPY.chargeback.caption,
    }
    const w = mount(LaneToggle, { props: { modelValue: 'usage', captions } })
    expect(w.find('[data-testid="lane-caption"]').text()).toContain('Every token you spent')
    expect(w.find('[data-testid="lane-caption"]').text()).not.toContain('Provider usage truth')
    await w.setProps({ modelValue: 'chargeback' })
    expect(w.find('[data-testid="lane-caption"]').text()).toContain(
      'Copilot is billed pooled per Business Unit',
    )
  })
})

describe('the chargeback caption says which part of "cost-of-record" it cannot deliver', () => {
  it('names the pooled grain AND the breakdowns it makes single-provider', () => {
    stubReportState('chargeback')
    const caption = mount(LaneToggle).find('[data-testid="lane-caption"]').text()
    expect(caption).toContain('pooled invoice per Business Unit')
    expect(caption).toMatch(/per-person and per-model breakdowns are Anthropic/i)
  })
})
