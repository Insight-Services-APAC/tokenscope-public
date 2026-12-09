// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import RateCardPreview from '../../../app/components/admin/RateCardPreview.vue'
import type { RateCardPreviewResponse } from '../../../shared/admin/rate-card-preview'

const base: RateCardPreviewResponse = {
  estimate: true,
  today: '2026-12-08',
  settled_through: '2026-12-07',
  month: '2026-11',
  has_usage: true,
  now_usd: 41200,
  new_usd: 38950,
  change_usd: -2250,
  change_pct: -5.46,
  lines: [
    { label: 'm1, output tokens', model: 'm1', token_type: 'output', now_usd: 19400, new_usd: 17500, change_usd: -1900 },
    { label: 'm1, cache reads', model: 'm1', token_type: 'cache-read', now_usd: 6100, new_usd: 5750, change_usd: -350 },
  ],
  other: { count: 3, now_usd: 15700, new_usd: 15700, change_usd: 0 },
  unpriced_now: false,
  unpriced_new: false,
  not_priced: false,
}

describe('RateCardPreview', () => {
  it('shows the lead, the table and the estimate note with the real month', () => {
    const w = mount(RateCardPreview, { props: { preview: base, loading: false, error: null } })
    expect(w.text()).toContain('New rate card · before you create it')
    expect(w.get('[data-testid="rc-preview-lead"]').text().replace(/\s+/g, ' ')).toBe(
      "On last month's usage this card would cost $38,950 where the current card costs $41,200: 5.5% less.",
    )
    expect(w.findAll('th[scope="col"]').map((h) => h.text())).toEqual(['Line', 'Now', 'New card', 'Change'])
    const rows = w.findAll('tbody tr').map((r) => r.text())
    expect(rows[0]).toContain('-$1,900')
    expect(rows[2]).toContain('Everything else')
    expect(rows[2]).toContain('no change')
    expect(w.get('[data-testid="rc-preview-note"]').text().replace(/\s+/g, ' ')).toBe(
      "An estimate from November's settled usage. Usage already costed keeps the card it was costed with.",
    )
  })

  it('says more or the same', () => {
    const more = mount(RateCardPreview, { props: { preview: { ...base, new_usd: 45320, change_usd: 4120, change_pct: 10 }, loading: false, error: null } })
    expect(more.get('[data-testid="rc-preview-lead"]').text()).toContain('10.0% more')
    const same = mount(RateCardPreview, { props: { preview: { ...base, new_usd: 41200, change_usd: 0, change_pct: 0 }, loading: false, error: null } })
    expect(same.get('[data-testid="rc-preview-lead"]').text()).toContain(': the same.')
  })

  it('says no usage to compare instead of the table', () => {
    const w = mount(RateCardPreview, { props: { preview: { ...base, has_usage: false, lines: [], other: null }, loading: false, error: null } })
    expect(w.get('[data-testid="rc-preview-empty"]').text()).toContain('No usage to compare')
    expect(w.find('table').exists()).toBe(false)
  })

  it('says rate cards do not price the tool instead of a table', () => {
    const w = mount(RateCardPreview, { props: { preview: { ...base, not_priced: true, has_usage: false, lines: [], other: null }, loading: false, error: null } })
    expect(w.get('[data-testid="rc-preview-not-priced"]').text()).toContain("Rate cards don't price this tool's usage, so there is nothing to compare.")
    expect(w.find('table').exists()).toBe(false)
    expect(w.find('[data-testid="rc-preview-empty"]').exists()).toBe(false)
  })

  it('has loading and error states', () => {
    const loading = mount(RateCardPreview, { props: { preview: null, loading: true, error: null } })
    expect(loading.find('[data-testid="rc-preview-loading"]').exists()).toBe(true)
    const err = mount(RateCardPreview, { props: { preview: null, loading: false, error: 'Forbidden' } })
    expect(err.get('[data-testid="rc-preview-error"]').attributes('role')).toBe('alert')
  })
})
