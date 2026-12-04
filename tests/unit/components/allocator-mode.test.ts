// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import AllocatorModeToggle from '../../../app/components/allocator/AllocatorModeToggle.vue'

describe('AllocatorModeToggle', () => {
  it('renders both cards with the selected one highlighted', async () => {
    const wrapper = mount(AllocatorModeToggle, {
      props: { modelValue: 'shared-pool' },
    })
    expect(wrapper.find('[data-testid="mode-shared-pool"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mode-per-dev-fixed"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mode-shared-pool"]').text()).toContain('Selected')
  })

  it('clicking per-dev-fixed emits update:modelValue (now selectable)', async () => {
    const wrapper = mount(AllocatorModeToggle, {
      props: { modelValue: 'shared-pool' },
    })
    await wrapper.find('[data-testid="mode-per-dev-fixed"]').trigger('click')
    const evt = wrapper.emitted('update:modelValue')
    expect(evt).toBeDefined()
    expect(evt![0]).toEqual(['per-dev-fixed'])
  })

  it('clicking the already-selected card re-emits the same value (idempotent)', async () => {
    const wrapper = mount(AllocatorModeToggle, {
      props: { modelValue: 'shared-pool' },
    })
    await wrapper.find('[data-testid="mode-shared-pool"]').trigger('click')
    const evt = wrapper.emitted('update:modelValue')
    expect(evt).toBeDefined()
    expect(evt![0]).toEqual(['shared-pool'])
  })
})
