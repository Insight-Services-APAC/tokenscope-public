// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import CouOwnersModal from '../../../app/components/admin/CouOwnersModal.vue'

const COU_ID = '9a1e0000-0000-4000-8000-0000000000c1'
const owner = (n: number, extra: Record<string, unknown> = {}) => ({
  teammate_id: `9a1e0000-0000-4000-8000-00000000010${n}`,
  display_name: `Owner ${n}`,
  email: `owner${n}@example.com`,
  ...extra,
})
const cou = (owners: ReturnType<typeof owner>[]) => ({ id: COU_ID, code: 'BU1', display_name: 'Unit one', owners })

describe('Business Unit owners modal', () => {
  it('shows refreshed owner diagnostics that arrive for the same unit id', async () => {
    const w = mount(CouOwnersModal, {
      props: { cou: cou([owner(1)]), regionId: 'r1' },
      global: { stubs: { UiButton: { template: '<button><slot /></button>' } } },
    })
    expect(w.find(`[data-testid="cou-owner-ambiguous-${owner(1).teammate_id}"]`).exists()).toBe(false)

    await w.setProps({ cou: cou([owner(1, { placement_status: 'ambiguous' }), owner(2)]) })

    expect(w.find(`[data-testid="cou-owner-ambiguous-${owner(1).teammate_id}"]`).exists()).toBe(true)
    expect(w.find('[data-testid="cou-owners-list"]').text()).toContain('Owner 2')
  })
})
