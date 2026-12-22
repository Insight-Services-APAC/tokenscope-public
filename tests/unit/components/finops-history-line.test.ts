// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import HistoryLine from '../../../app/components/finops/HistoryLine.vue'
import type { HistoryPoint } from '../../../shared/finops/opportunities'

const point = (day: string, high: number): HistoryPoint => ({ day, low: high / 2, high })
const view = (points: HistoryPoint[]) => mount(HistoryLine, { props: { points } })

describe('FinOps history line', () => {
  it('with one night shows the dot and when history starts, and draws no line or band', () => {
    const w = view([point('2026-12-17', 8000)])
    expect(w.find('[data-testid="finops-history-dot"]').exists()).toBe(true)
    expect(w.find('polyline').exists()).toBe(false)
    expect(w.find('polygon').exists()).toBe(false)
    expect(w.find('[data-testid="finops-history-start"]').text()).toBe('History starts 17 Dec 2026')
    expect(w.find('svg').attributes('aria-label')).toBe(
      'History starts 17 Dec 2026: $4,000 to $8,000 a month on 17 Dec 2026. The line draws from the third night.',
    )
  })

  it('with two nights still shows the dot and the start day, labelled with the latest night', () => {
    const w = view([point('2026-12-16', 6000), point('2026-12-17', 8000)])
    expect(w.find('[data-testid="finops-history-dot"]').exists()).toBe(true)
    expect(w.find('polyline').exists()).toBe(false)
    expect(w.find('polygon').exists()).toBe(false)
    expect(w.find('[data-testid="finops-history-start"]').text()).toBe('History starts 16 Dec 2026')
    expect(w.find('svg').attributes('aria-label')).toBe(
      'History starts 16 Dec 2026: $4,000 to $8,000 a month on 17 Dec 2026. The line draws from the third night.',
    )
  })

  it('with three nights draws the line and the band, and drops the start text', () => {
    const w = view([point('2026-12-15', 5000), point('2026-12-16', 6000), point('2026-12-17', 8000)])
    expect(w.find('polyline').exists()).toBe(true)
    expect(w.find('polygon').exists()).toBe(true)
    expect(w.find('[data-testid="finops-history-start"]').exists()).toBe(false)
    expect(w.find('[data-testid="finops-history-dot"]').exists()).toBe(false)
    expect(w.find('svg').attributes('aria-label')).toBe('From $2,500 to $5,000 a month on 15 Dec 2026 to $4,000 to $8,000 on 17 Dec 2026.')
  })

  it('places points by date, so weekly points take seven times the room of nightly ones', () => {
    const w = view([point('2026-12-01', 100), point('2026-12-08', 100), point('2026-12-09', 100)])
    const xs = w.find('polyline').attributes('points')!.split(' ').map((p) => Number(p.split(',')[0]))
    expect(xs[0]).toBe(0)
    expect(xs[1]).toBeCloseTo(210, 5)
    expect(xs[2]).toBe(240)
  })

  it('reads the start day as a UTC day, never shifted by the local zone', () => {
    const w = view([point('2026-01-01', 100)])
    expect(w.find('[data-testid="finops-history-start"]').text()).toBe('History starts 1 Jan 2026')
  })

  it('with no history says so and draws nothing', () => {
    const w = view([])
    expect(w.find('svg').attributes('aria-label')).toBe('No history yet.')
    expect(w.find('circle').exists()).toBe(false)
  })
})
