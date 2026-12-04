// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import UnitBackingToggle from '../../../app/components/ai-budget/UnitBackingToggle.vue'

const find = (props: { features: string[] | null; unitCount: number; open?: boolean }) =>
  mount(UnitBackingToggle, { props: { open: false, ...props } }).find('[data-testid="unit-backing-toggle"]')

describe('who-stands-behind toggle', () => {
  it('is present with the Budget switch on and two or more units', async () => {
    const b = find({ features: ['ai-budget'], unitCount: 2 })
    expect(b.exists()).toBe(true)
    expect(b.text()).toBe('Who stands behind the spend?')
  })
  it('says how to go back while open', () => {
    expect(find({ features: ['ai-budget'], unitCount: 3, open: true }).text()).toBe('Back to the unit')
  })
  it('is absent with the switch off, before capabilities load, or with one unit', () => {
    expect(find({ features: ['m365-copilot'], unitCount: 5 }).exists()).toBe(false)
    expect(find({ features: null, unitCount: 5 }).exists()).toBe(false)
    expect(find({ features: ['ai-budget'], unitCount: 1 }).exists()).toBe(false)
  })
  it('tells its parent when pressed', async () => {
    const w = mount(UnitBackingToggle, { props: { features: ['ai-budget'], unitCount: 2, open: false } })
    await w.find('button').trigger('click')
    expect(w.emitted('toggle')).toHaveLength(1)
  })
})
