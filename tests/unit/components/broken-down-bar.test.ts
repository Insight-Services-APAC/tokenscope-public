// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import BrokenDownBar, { type BrokenDownSegment } from '../../../app/components/usage/BrokenDownBar.vue'

const segments = (): BrokenDownSegment[] => [
  { key: 'own-tag', label: 'Tagged by the person', usd: 20, colour: 'var(--brand-harmony)' },
  { key: 'own-default', label: 'Their default', usd: 0, colour: 'var(--brand-harmony-lite)' },
  { key: 'assigned', label: 'Assigned by a manager', usd: 50, colour: 'var(--brand-vision)', detail: '227 people' },
  { key: 'not-broken-down', label: 'Not broken down yet', usd: 30, colour: 'hatch' },
]
const mountBar = (over: Record<string, unknown> = {}) =>
  mount(BrokenDownBar, {
    props: { segments: segments(), total: 100, label: 'Finance, October: how usage was broken down', ...over },
  })
const widthOf = (w: ReturnType<typeof mountBar>, key: string) =>
  w.find(`[data-segment="${key}"]`).attributes('style') ?? ''

describe('BrokenDownBar segments', () => {
  it('draws each part as its share of the total, in the order given', () => {
    const w = mountBar()
    expect(w.findAll('[data-segment]').map((s) => s.attributes('data-segment'))).toEqual([
      'own-tag',
      'assigned',
      'not-broken-down',
    ])
    expect(widthOf(w, 'own-tag')).toContain('width: 20%')
    expect(widthOf(w, 'assigned')).toContain('width: 50%')
    expect(widthOf(w, 'not-broken-down')).toContain('width: 30%')
  })

  it('a zero part draws no segment and no legend entry', () => {
    const w = mountBar()
    expect(w.find('[data-segment="own-default"]').exists()).toBe(false)
    expect(w.find('[data-legend="own-default"]').exists()).toBe(false)
  })

  it('widths are shares of the total, not of the parts: parts that fall short leave the bar short', () => {
    const w = mountBar({ total: 200 })
    expect(widthOf(w, 'own-tag')).toContain('width: 10%')
    expect(widthOf(w, 'assigned')).toContain('width: 25%')
    expect(widthOf(w, 'not-broken-down')).toContain('width: 15%')
  })

  it('a part larger than the total is capped at the full bar', () => {
    const w = mountBar({ total: 10 })
    expect(widthOf(w, 'assigned')).toContain('width: 100%')
  })

  it('a zero total draws zero-width segments, never NaN', () => {
    const w = mountBar({ total: 0 })
    expect(widthOf(w, 'assigned')).toContain('width: 0%')
    expect(w.html()).not.toContain('NaN')
  })

  it('"hatch" is drawn as a pattern; a colour is passed through', () => {
    const w = mountBar()
    expect(widthOf(w, 'not-broken-down')).toContain('repeating-linear-gradient')
    expect(widthOf(w, 'not-broken-down')).not.toContain('background: hatch')
    expect(widthOf(w, 'assigned')).toContain('var(--brand-vision)')
  })
})

describe('BrokenDownBar in words', () => {
  it('the bar is an image that says the same breakdown', () => {
    const bar = mountBar().find('[role="img"]')
    expect(bar.attributes('aria-label')).toBe(
      'Finance, October: how usage was broken down: Tagged by the person $20.00, Assigned by a manager $50.00, Not broken down yet $30.00',
    )
  })

  it('says so when there is nothing to break down', () => {
    const w = mountBar({ segments: segments().map((s) => ({ ...s, usd: 0 })), total: 0 })
    expect(w.find('[role="img"]').attributes('aria-label')).toBe(
      'Finance, October: how usage was broken down: nothing to break down',
    )
    expect(w.findAll('[data-segment]')).toHaveLength(0)
    expect(w.find('[data-legend]').exists()).toBe(false)
  })
})

describe('BrokenDownBar legend', () => {
  it('names each drawn part with its amount, and its detail when it has one', () => {
    const w = mountBar()
    const legend = (key: string) => w.find(`[data-legend="${key}"]`).text().replace(/\s+/g, ' ')
    expect(legend('own-tag')).toBe('Tagged by the person $20.00')
    expect(legend('assigned')).toBe('Assigned by a manager, 227 people $50.00')
    expect(legend('not-broken-down')).toBe('Not broken down yet $30.00')
  })

  it('can hide the amounts', () => {
    const w = mountBar({ amounts: false })
    expect(w.find('[data-legend="assigned"]').text().replace(/\s+/g, ' ')).toBe('Assigned by a manager, 227 people')
    expect(w.text()).not.toContain('$')
  })

  it('is left out for a row that shares its table\'s legend; the bar and its words stay', () => {
    const w = mountBar({ legend: false })
    expect(w.find('[data-legend]').exists()).toBe(false)
    expect(w.findAll('[data-segment]')).toHaveLength(3)
    expect(w.find('[role="img"]').attributes('aria-label')).toContain('Assigned by a manager $50.00')
  })
})
