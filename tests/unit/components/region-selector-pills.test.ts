// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import UiRegionSelector from '../../../app/components/ui/RegionSelector.vue'

const options = [
  { id: 'all', code: 'all', displayName: 'All regions' },
  { id: 'r-apac', code: 'apac', displayName: 'APAC' },
  { id: 'r-emea', code: 'emea', displayName: 'EMEA' },
]

const mountSel = (modelValue = 'all') =>
  mount(UiRegionSelector, { props: { modelValue, options } })

describe('UiRegionSelector — pills, not a dropdown', () => {
  it('renders one BUTTON per width, and no select element at all', () => {
    const w = mountSel()
    expect(w.findAll('button').map((b) => b.text())).toEqual(['All regions', 'APAC', 'EMEA'])
    expect(w.find('select').exists()).toBe(false)
    expect(w.find('option').exists()).toBe(false)
  })

  it('emits the chosen width id on click', async () => {
    const w = mountSel()
    await w.findAll('button')[1]!.trigger('click')
    expect(w.emitted('update:modelValue')).toEqual([['r-apac']])
  })
})

describe('UiRegionSelector — the active width is exposed to assistive tech', () => {
  it('marks exactly ONE pill pressed, and it is the selected width', () => {
    const w = mountSel('r-apac')
    const pressed = w.findAll('button').filter((b) => b.attributes('aria-pressed') === 'true')
    expect(pressed).toHaveLength(1)
    expect(pressed[0]!.text()).toBe('APAC')
  })

  it('moves the pressed state when the model changes', async () => {
    const w = mountSel('all')
    expect(w.find('[data-testid="region-pill-all"]').attributes('aria-pressed')).toBe('true')
    await w.setProps({ modelValue: 'r-emea' })
    expect(w.find('[data-testid="region-pill-all"]').attributes('aria-pressed')).toBe('false')
    expect(w.find('[data-testid="region-pill-emea"]').attributes('aria-pressed')).toBe('true')
  })

  it('is a labelled toggle GROUP, like the drivers axis chips', () => {
    const g = mountSel().find('[data-testid="region-select"]')
    expect(g.attributes('role')).toBe('group')
    expect(g.attributes('aria-label')).toBe('Region')
  })
})

describe('UiRegionSelector — the row wraps rather than clipping', () => {
  it('wraps', () => {
    expect(mountSel().find('[data-testid="region-select"]').classes()).toContain('flex-wrap')
  })

  it('every pill is reachable as a real button — never a title-only affordance', () => {
    for (const b of mountSel().findAll('button')) {
      expect(b.attributes('type')).toBe('button')
      expect(b.text().length).toBeGreaterThan(0)
    }
  })
})
