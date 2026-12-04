// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import PlacementRuleOffer from '../../../app/components/admin/PlacementRuleOffer.vue'

const ROWS = [
  { id: 'a', department: 'Sales-Solution', company_name: 'Insight EMEA' },
  { id: 'b', department: 'Sales-Solution', company_name: 'Insight EMEA' },
  { id: 'z', department: 'Delivery', company_name: 'Insight EMEA' },
]

function mountOffer(props: Partial<InstanceType<typeof PlacementRuleOffer>['$props']> = {}) {
  return mount(PlacementRuleOffer, {
    props: {
      teammateIds: ['a', 'b'],
      rows: ROWS,
      orgUnitId: 'ou-core',
      orgUnitName: 'EMEA Solutions Core',
      ...props,
    },
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('PlacementRuleOffer — which rule it offers', () => {
  it('offers every attribute the BATCH agrees on, and pre-selects the narrowest', () => {
    const w = mountOffer()
    expect(w.find('[data-testid="placement-rule-offer"]').exists()).toBe(true)
    expect(w.find('[data-testid="rule-offer-option-department"]').exists()).toBe(true)
    expect(w.find('[data-testid="rule-offer-option-companyName"]').exists()).toBe(true)
    const checked = w.findAll('input[type="radio"]').filter((i) => (i.element as HTMLInputElement).checked)
    expect(checked).toHaveLength(1)
    expect(checked[0]!.attributes('value')).toBe('department')
  })

  it('does not offer an attribute the batch DISAGREES on', () => {
    const w = mountOffer({ teammateIds: ['a', 'b', 'z'] })
    expect(w.find('[data-testid="rule-offer-option-department"]').exists()).toBe(false)
    expect(w.find('[data-testid="rule-offer-option-companyName"]').exists()).toBe(true)
  })

  it('does not offer an attribute nobody has a value for — a rule from no reading is a guess', () => {
    const w = mountOffer({
      rows: [
        { id: 'a', department: 'Sales-Solution', company_name: null },
        { id: 'b', department: 'Sales-Solution', company_name: '   ' },
      ],
    })
    expect(w.find('[data-testid="rule-offer-option-department"]').exists()).toBe(true)
    expect(w.find('[data-testid="rule-offer-option-companyName"]').exists()).toBe(false)
  })

  it('does not offer an attribute only SOME of the batch has a value for', () => {
    const w = mountOffer({
      rows: [
        { id: 'a', department: 'Sales-Solution', company_name: 'Insight EMEA' },
        { id: 'b', department: 'Sales-Solution', company_name: null },
      ],
    })
    expect(w.find('[data-testid="rule-offer-option-department"]').exists()).toBe(true)
    expect(w.find('[data-testid="rule-offer-option-companyName"]').exists()).toBe(false)
  })

  it('offers nothing at all when the batch shares nothing', () => {
    const w = mountOffer({
      rows: [
        { id: 'a', department: 'Sales', company_name: 'X' },
        { id: 'b', department: 'Delivery', company_name: 'Y' },
      ],
    })
    expect(w.find('[data-testid="placement-rule-offer"]').exists()).toBe(false)
  })

  it('posts a UNIT rule for the chosen attribute — never a region rule', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ id: 'rule-1' })
    vi.stubGlobal('$fetch', fetchSpy)
    const w = mountOffer()
    await w.find('[data-testid="rule-offer-create"]').trigger('click')
    await flushPromises()

    expect(fetchSpy).toHaveBeenCalledWith('/api/v1/admin/directory-region-rules', {
      method: 'POST',
      body: {
        attribute: 'department',
        match_mode: 'exact',
        match_value: 'Sales-Solution',
        org_unit_id: 'ou-core',
      },
    })
    expect(w.emitted('created')).toEqual([[{ attribute: 'department', value: 'Sales-Solution' }]])
  })

  describe('when an existing higher-precedence rule already decides the batch', () => {
    const COMPANY_RULE = {
      attribute: 'companyName',
      match_mode: 'exact',
      match_value: 'insight emea',
      match_value_raw: 'Insight EMEA',
      org_unit_id: 'ou-elsewhere',
      org_unit_display_name: 'EMEA Delivery',
    }

    it('warns, names the rule that wins, and does not pre-select the shadowed one', async () => {
      const w = mountOffer({ existingRules: [COMPANY_RULE] })
      const checked = w.findAll('input[type="radio"]').filter((i) => (i.element as HTMLInputElement).checked)
      expect(checked[0]!.attributes('value')).toBe('companyName')

      await w.find('[data-testid="rule-offer-option-department"]').find('input').setValue()
      const warning = w.find('[data-testid="rule-offer-shadow"]')
      expect(warning.exists()).toBe(true)
      expect(warning.text()).toContain('Insight EMEA')
      expect(warning.text()).toContain('EMEA Delivery')
      expect(warning.text()).toContain('2 of the 2')
    })

    it('is not a shadow when the existing rule points at the SAME cost centre', () => {
      const w = mountOffer({
        existingRules: [{ ...COMPANY_RULE, org_unit_id: 'ou-core', org_unit_display_name: 'EMEA Solutions Core' }],
      })
      const checked = w.findAll('input[type="radio"]').filter((i) => (i.element as HTMLInputElement).checked)
      expect(checked[0]!.attributes('value')).toBe('department')
      expect(w.find('[data-testid="rule-offer-shadow"]').exists()).toBe(false)
    })

    it('a rule on a LOWER-precedence attribute does not shadow anything', () => {
      const w = mountOffer({
        existingRules: [{
          attribute: 'department', match_mode: 'exact', match_value: 'sales-solution',
          match_value_raw: 'Sales-Solution', org_unit_id: 'ou-elsewhere', org_unit_display_name: 'EMEA Delivery',
        }],
      })
      const checked = w.findAll('input[type="radio"]').filter((i) => (i.element as HTMLInputElement).checked)
      expect(checked[0]!.attributes('value')).toBe('department')
      expect(w.find('[data-testid="rule-offer-shadow"]').exists()).toBe(false)
    })

    it('a PREFIX rule on a broader attribute shadows too — the matcher scans prefixes', async () => {
      const w = mountOffer({
        existingRules: [{
          attribute: 'companyName', match_mode: 'prefix', match_value: 'insight ',
          match_value_raw: 'Insight ', org_unit_id: 'ou-elsewhere', org_unit_display_name: 'EMEA Delivery',
        }],
      })
      const checked = w.findAll('input[type="radio"]').filter((i) => (i.element as HTMLInputElement).checked)
      expect(checked[0]!.attributes('value')).toBe('companyName')
      await w.find('[data-testid="rule-offer-option-department"]').find('input').setValue()
      expect(w.find('[data-testid="rule-offer-shadow"]').text()).toContain('EMEA Delivery')
    })
  })

  it('declining creates nothing', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('$fetch', fetchSpy)
    const w = mountOffer()
    await w.find('[data-testid="rule-offer-dismiss"]').trigger('click')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(w.emitted('dismiss')).toHaveLength(1)
  })

  it('a refusal is shown and nothing is claimed to have been created', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({
      statusCode: 403,
      data: { data: { detail: 'Region admin scope does not include this region.' } },
    }))
    const w = mountOffer()
    await w.find('[data-testid="rule-offer-create"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="rule-offer-error"]').text()).toContain('scope does not include')
    expect(w.emitted('created')).toBeUndefined()
  })
})
