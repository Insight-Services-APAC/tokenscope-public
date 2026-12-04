// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import AdoptionByUnit from '../../../app/components/admin/AdoptionByUnit.vue'
import type { AdoptionByUnit as Adoption } from '../../../shared/admin/overview'

const U1 = '9a1e0000-0000-4000-8000-000000000001'
const base: Adoption = {
  through: '2026-12-03',
  units: [
    { unitId: U1, name: 'Platform', people: 12, device: 9, usedAi: 8, tagged: 3 },
    { unitId: null, name: 'No Business Unit', people: 0, device: 0, usedAi: 0, tagged: 0 },
  ],
}

describe('AdoptionByUnit', () => {
  it('shows counts with a share of People and an accessible table', () => {
    const w = mount(AdoptionByUnit, { props: { adoption: base } })
    expect(w.get('[data-testid="admin-adoption"]').attributes('aria-labelledby')).toBe('adoption-h')
    expect(w.get('[data-testid="admin-adoption-sub"]').text()).toContain('up to 3 Dec (UTC)')
    expect(w.get(`[data-testid="admin-adoption-people-${U1}"]`).text()).toBe('12')
    expect(w.get(`[data-testid="admin-adoption-used-${U1}"]`).text()).toBe('8 · 67%')
    expect(w.get(`[data-testid="admin-adoption-tagged-${U1}"]`).text()).toBe('3 · 25%')
    expect(w.findAll('th[scope="col"]').length).toBe(5)
    expect(w.get(`[data-testid="admin-adoption-name-${U1}"]`).attributes('scope')).toBe('row')
    expect(w.get('[data-testid="admin-adoption-used-none"]').text()).toBe('0')
  })

  it('shows a dash when nothing is settled yet', () => {
    const w = mount(AdoptionByUnit, {
      props: { adoption: { through: null, units: [{ unitId: U1, name: 'Platform', people: 4, device: 2, usedAi: null, tagged: null }] } },
    })
    expect(w.get(`[data-testid="admin-adoption-used-${U1}"]`).text()).toBe('-')
    expect(w.get(`[data-testid="admin-adoption-tagged-${U1}"]`).text()).toBe('-')
    expect(w.get(`[data-testid="admin-adoption-device-${U1}"]`).text()).toBe('2 · 50%')
  })

  it('shows the empty state when there are no people', () => {
    const w = mount(AdoptionByUnit, { props: { adoption: { through: '2026-12-03', units: [] } } })
    expect(w.get('[data-testid="admin-adoption-empty"]').text()).toContain('No people yet.')
    expect(w.find('table').exists()).toBe(false)
  })

  it('shows the 10 largest units and No Business Unit, and Show all expands in place', async () => {
    const units: Adoption['units'] = Array.from({ length: 12 }, (_, i) => ({
      unitId: `9a1e0000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      name: `Unit ${i}`, people: 20 - i, device: 0, usedAi: 0, tagged: 0,
    }))
    units.push({ unitId: null, name: 'No Business Unit', people: 2, device: 0, usedAi: 0, tagged: 0 })
    const w = mount(AdoptionByUnit, { props: { adoption: { through: '2026-12-03', units } } })
    const shown = () => w.findAll('tbody tr').map((r) => r.get('th').text())
    expect(shown()).toEqual([...Array.from({ length: 10 }, (_, i) => `Unit ${i}`), 'No Business Unit'])
    const more = w.get('[data-testid="admin-adoption-more"]')
    expect(more.text()).toBe('Show all (12)')
    expect(more.attributes('aria-expanded')).toBe('false')
    await more.trigger('click')
    expect(shown()).toHaveLength(13)
    expect(w.findAll('tbody tr').reduce((n, r) => n + Number(r.findAll('td')[0]!.text()), 0)).toBe(units.reduce((n, u) => n + u.people, 0))
    expect(w.get('[data-testid="admin-adoption-more"]').text()).toBe('Show fewer')
  })

  it('has no Show all control when every unit fits', () => {
    const w = mount(AdoptionByUnit, { props: { adoption: base } })
    expect(w.find('[data-testid="admin-adoption-more"]').exists()).toBe(false)
  })
})
