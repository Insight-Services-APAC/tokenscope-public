// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import OrgUnitDialog from '../../../app/components/admin/OrgUnitDialog.vue'
import OrgUnitFinanceCode from '../../../app/components/admin/OrgUnitFinanceCode.vue'
import type { OrgNode } from '../../../app/components/admin/OrgTree.vue'

const node = (over: Partial<OrgNode> = {}): OrgNode => ({
  id: '9a1e0000-0000-4000-8000-000000000001', parent_id: null, path: 'r.bu', depth: 1, code: 'bu', display_name: 'BU',
  unit_type: 'bu', is_cost_owning_unit: true, teammate_count: 0, project_count: 0, owners: [], is_default: false,
  default_occupancy: null, ...over,
})

vi.mock('../../../app/composables/useModalA11y', () => ({ useModalA11y: (o: { onOpen?: () => void }) => o.onOpen?.() }))

afterEach(() => vi.unstubAllGlobals())

async function open(n: OrgNode, mode: 'edit' | 'create' = 'edit') {
  const fetchMock = vi.fn(async () => ({}))
  vi.stubGlobal('$fetch', fetchMock)
  const w = mount(OrgUnitDialog, { props: { mode, regionId: 'r', node: n, parents: [] }, global: { stubs: { UiButton: { template: '<button v-bind="$attrs"><slot /></button>' } } } })
  await flushPromises()
  return { w, fetchMock }
}

describe('Finance code in the unit dialog', () => {
  it('shows the field with its label and helper text, seeded from the unit', async () => {
    const { w } = await open(node({ finance_code: '4410' }))
    expect(w.text()).toContain('Finance code (optional)')
    expect(w.text()).toContain('The code your finance system uses for this Business Unit. Goes in the ledger download.')
    expect((w.find('[data-testid="oud-finance-code"]').element as HTMLInputElement).value).toBe('4410')
  })

  it('sends the trimmed code, and null when the box is emptied', async () => {
    const { w, fetchMock } = await open(node({ finance_code: '4410' }))
    await w.find('[data-testid="oud-finance-code"]').setValue('  7788  ')
    await w.find('[data-testid="oud-submit"]').trigger('click')
    await flushPromises()
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ method: 'PATCH', body: { finance_code: '7788' } })
    await w.find('[data-testid="oud-finance-code"]').setValue('   ')
    await w.find('[data-testid="oud-submit"]').trigger('click')
    await flushPromises()
    expect((fetchMock.mock.calls[1] as unknown[])[1]).toMatchObject({ body: { finance_code: null } })
  })

  it('is not offered when creating a unit', async () => {
    const { w } = await open(node(), 'create')
    expect(w.find('[data-testid="oud-finance-code"]').exists()).toBe(false)
  })
})

describe('Finance code on the tree row', () => {
  it('reads "Finance code 4410" when set and renders nothing when unset', () => {
    expect(mount(OrgUnitFinanceCode, { props: { code: 'bu', financeCode: '4410' } }).text()).toBe('Finance code 4410')
    expect(mount(OrgUnitFinanceCode, { props: { code: 'bu', financeCode: null } }).html()).not.toContain('Finance code')
    expect(mount(OrgUnitFinanceCode, { props: { code: 'bu' } }).html()).not.toContain('Finance code')
  })
})
