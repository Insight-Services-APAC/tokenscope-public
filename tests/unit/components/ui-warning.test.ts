// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import UiWarning from '../../../app/components/ui/Warning.vue'

describe('UiWarning', () => {
  it('is announced (role alert) and is not colour alone: it carries a sign and the word Warning', () => {
    const w = mount(UiWarning, { slots: { default: 'This top-up is $60,000. Check the amount.' } })
    expect(w.attributes('role')).toBe('alert')
    expect(w.text()).toContain('Warning:')
    expect(w.text()).toContain('This top-up is $60,000. Check the amount.')
    expect(w.find('[aria-hidden="true"]').exists()).toBe(true)
  })
})
