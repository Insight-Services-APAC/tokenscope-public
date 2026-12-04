// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ReportBand from '../../../app/components/reporting/ReportBand.vue'

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

describe('ReportBand', () => {
  it('states the window and the basis, and wraps its cards', () => {
    const w = mount(ReportBand, {
      props: { windowLabel: 'Last 60 days', basis: 'rolling · daily', note: 'does not sum into July' },
      slots: { default: '<p data-testid="child">a card</p>' },
    })
    expect(norm(w.find('[data-testid="report-band-window"]').text())).toBe('Last 60 days')
    expect(norm(w.find('[data-testid="report-band-basis"]').text())).toBe('rolling · daily')
    expect(norm(w.find('[data-testid="report-band-note"]').text())).toBe('does not sum into July')
    expect(w.find('[data-testid="child"]').exists()).toBe(true)
  })

  it('keeps its heading on the same printed page as the first card (#605)', () => {
    const w = mount(ReportBand, { props: { windowLabel: 'Last 60 days' } })
    expect(w.find('[data-testid="report-band-window"]').element.parentElement?.className).toContain('print:break-after-avoid')
  })

  it('renders NO note when the caller passes none', () => {
    const w = mount(ReportBand, {
      props: { windowLabel: 'July 2026', basis: 'attributed usage · APAC · month to date' },
    })
    expect(w.find('[data-testid="report-band-note"]').exists()).toBe(false)
    expect(norm(w.text())).not.toContain('does not sum into')
  })

  it('renders NO header at all when the caller passes no window label', () => {
    const w = mount(ReportBand, { slots: { default: '<p data-testid="child">a card</p>' } })
    expect(w.find('[data-testid="report-band-window"]').exists()).toBe(false)
    expect(w.find('[data-testid="report-band-basis"]').exists()).toBe(false)
    expect(w.find('[data-testid="report-band-note"]').exists()).toBe(false)
    expect(w.find('[data-testid="child"]').exists()).toBe(true)
  })

  it('a basis or note without a window label renders nothing — never a headerless caveat', () => {
    const w = mount(ReportBand, { props: { basis: 'rolling · daily', note: 'does not sum into July' } })
    expect(w.find('[data-testid="report-band-basis"]').exists()).toBe(false)
    expect(w.find('[data-testid="report-band-note"]').exists()).toBe(false)
  })

  it('publishes no money figure of its own', () => {
    const w = mount(ReportBand, {
      props: { windowLabel: 'July 2026', basis: 'attributed usage · APAC · month to date' },
    })
    expect(w.text()).not.toMatch(/\$/)
  })
})
