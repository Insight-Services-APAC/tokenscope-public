// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ConsumptionCard from '../../../app/components/allocator/ConsumptionCard.vue'

const card = (props: { usedUsd: number; totalUsd: number; lowerBound?: boolean }) => mount(ConsumptionCard, { props })
const badge = '[data-testid="consumption-status"]'

describe('the budget editor states an incomplete total as a lower bound', () => {
  it('a complete total is exact and has its status', () => {
    const w = card({ usedUsd: 30.08, totalUsd: 100 })
    expect(w.text()).toContain('$30.08')
    expect(w.text()).not.toContain('at least')
    expect(w.find(badge).exists()).toBe(true)
    expect(w.find('[data-testid="consumption-lower-bound"]').exists()).toBe(false)
  })

  it('with unpriced Codex usage left out it reads "at least" and never shows the green status', () => {
    const w = card({ usedUsd: 30.08, totalUsd: 100, lowerBound: true })
    expect(w.text()).toContain('at least $30.08')
    expect(w.text()).toContain('at least 30%')
    expect(w.find(badge).exists()).toBe(false)
    expect(w.find('[data-testid="consumption-lower-bound"]').text()).toContain('no price yet')
  })

  it('the bar takes a neutral colour below the warning level and tells a screen reader "at least"', () => {
    const bar = (w: ReturnType<typeof card>) => w.find('[role="progressbar"]')
    const low = bar(card({ usedUsd: 30.08, totalUsd: 100, lowerBound: true }))
    expect(low.attributes('aria-valuetext')).toBe('at least 30%')
    expect(low.html()).toContain('bg-carbon-3')
    expect(low.html()).not.toContain('brand-harmony')
    expect(bar(card({ usedUsd: 0, totalUsd: 100, lowerBound: true })).attributes('aria-valuetext')).toBe('Unknown share')
    const over = bar(card({ usedUsd: 130, totalUsd: 100, lowerBound: true }))
    expect(over.html()).toContain('to-rag-red')
    expect(over.attributes('aria-valuetext')).toBe('at least 130%')
    const exact = bar(card({ usedUsd: 30.08, totalUsd: 100 }))
    expect(exact.html()).toContain('brand-harmony')
    expect(exact.attributes('aria-valuetext')).toBeUndefined()
  })

  it('a lower bound over the budget is still over it, by at least that much', () => {
    const w = card({ usedUsd: 130, totalUsd: 100, lowerBound: true })
    expect(w.find(badge).exists()).toBe(true)
    expect(w.find('[data-testid="consumption-over-banner"]').text()).toContain('at least $30.00 over')
  })

  it('nothing priced at all is Unknown, not $0.00', () => {
    const w = card({ usedUsd: 0, totalUsd: 100, lowerBound: true })
    expect(w.text()).toContain('Unknown')
    expect(w.text()).not.toContain('$0.00')
  })
})
