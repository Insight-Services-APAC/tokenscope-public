// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import SpendPerDeveloperCard from '../../../app/components/reporting/SpendPerDeveloperCard.vue'
import type { PerDeveloperSeries } from '../../../shared/reports/per-developer'

const global = {
  stubs: { ClientOnly: { template: '<div><slot /></div>' }, VChart: true },
}

const points = Array.from({ length: 60 }, (_, i) => ({
  day: `2026-06-${String((i % 28) + 1).padStart(2, '0')}`,
  spendUsd: 100 + i,
  activeDevelopers: 10,
  perDeveloperUsd: (100 + i) / 10,
}))

const series: PerDeveloperSeries = {
  window: { from: '2026-06-01', to: '2026-07-30' },
  points,
  deltaDays: 30,
  deltas: {
    perDeveloperUsd: { recent: 8.45, prior: 4.75, deltaPct: 0.78 },
    activeDevelopers: { recent: 165.1, prior: 121.9, deltaPct: 0.35 },
    totalSpendUsd: { recent: 41_840.67, prior: 17_377.06, deltaPct: 1.41 },
  },
}

const mountCard = (over: Partial<PerDeveloperSeries> = {}) =>
  mount(SpendPerDeveloperCard, {
    props: { series: { ...series, ...over }, windowLabel: 'Last 60 days' },
    global,
  })

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

describe('SpendPerDeveloperCard — the deltas are the answer, not narrated', () => {
  it('states no verdict about numbers the reader can see', () => {
    const text = norm(mountCard().text())
    expect(text).not.toContain('Both headcount and per-head spend moved')
    expect(text).not.toContain('the change is headcount, not behaviour')
    expect(text).not.toContain('this is the conversation to have')
    expect(mountCard().find('[data-testid="per-developer-verdict"]').exists()).toBe(false)
  })

  it('carries no methodology paragraph', () => {
    const text = norm(mountCard().text())
    expect(text).not.toContain('Each point is that day')
    expect(text).not.toContain('a period figure is the mean of daily counts')
    expect(text).not.toContain('the same basis as the deltas above')
    expect(text).not.toContain('a gap in the line, not a zero')
  })

  it('shows percentage + label per delta, with no before→after parenthetical', () => {
    const row = norm(mountCard().find('[data-testid="per-developer-deltas"]').text())
    expect(row).toContain('per head')
    expect(row).toContain('active developers')
    expect(row).toContain('total spend')
    expect(row).not.toContain('→')
    expect(row).not.toContain('$4.75')
    expect(row).not.toContain('121.9')
    expect(row).not.toContain('$17,377.06')
  })
})

describe('SpendPerDeveloperCard — what survives the sweep', () => {
  it('keeps the insufficient-data state, which is honest rather than commentary', () => {
    const w = mountCard({ deltas: null })
    expect(norm(w.find('[data-testid="per-developer-no-deltas"]').text())).toBe(
      'Needs two full 30-day halves to compare.',
    )
  })

  it('keeps the card naming what it measures, once, at the top', () => {
    expect(norm(mountCard().text())).toContain(
      'Daily attributed usage divided by developers active that day',
    )
  })
})
