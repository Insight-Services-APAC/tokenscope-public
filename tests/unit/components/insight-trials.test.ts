// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import InsightTrials from '../../../app/components/usage/InsightTrials.vue'
import type { InsightTrial } from '../../../shared/usage/insight-trial'

const STUBS = {
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiButton: { props: ['disabled'], emits: ['click'], template: '<button :disabled="disabled" @click="$emit(`click`)"><slot /></button>' },
}

const trial = (patch: Partial<InsightTrial>): InsightTrial => ({
  finding_id: 'frontier-overreliance',
  title: 'lighter models for routine work',
  started_on: '2026-11-15',
  settled_days: 5,
  ready: false,
  measure: null,
  verdict: null,
  saved_usd: null,
  ...patch,
})

const render = (trials: InsightTrial[], stopping: string | null = null) =>
  mount(InsightTrials, { props: { trials, stopping }, global: { stubs: STUBS } })

describe('What you are trying', () => {
  it('before 14 settled days it shows the start day, the count and what is left, not a verdict', () => {
    const w = render([trial({})])
    expect(w.text()).toContain("You're trying lighter models for routine work")
    expect(w.text()).toContain('Since 15 Nov · 5 settled days')
    expect(w.get('[data-testid="trial-progress-frontier-overreliance"]').text()).toContain('9 to go')
    expect(w.find('[data-testid="trial-verdict-frontier-overreliance"]').exists()).toBe(false)
  })

  it('once ready it shows before and after and what it saved', () => {
    const w = render([trial({
      ready: true, settled_days: 14, verdict: 'working', saved_usd: '12.40',
      measure: { label: 'Spend on frontier models', unit: 'share', better: 'down', before: 0.9, after: 0.4 },
    })])
    expect(w.get('[data-testid="trial-measure-frontier-overreliance"]').text()).toBe('Spend on frontier models: 90% → 40%')
    expect(w.get('[data-testid="trial-verdict-frontier-overreliance"]').text()).toContain("It's working: about $12.40 saved so far.")
  })

  it('past 28 days it says the comparison and the saving cover its first 28 days', () => {
    const w = render([trial({
      ready: true, settled_days: 40, verdict: 'working', saved_usd: '12.40',
      measure: { label: 'Spend on frontier models', unit: 'share', better: 'down', before: 0.9, after: 0.4 },
    })])
    expect(w.get('[data-testid="trial-measure-frontier-overreliance"]').text()).toBe('Spend on frontier models: 90% → 40% (over its first 28 days)')
    expect(w.get('[data-testid="trial-verdict-frontier-overreliance"]').text()).toContain('about $12.40 saved in its first 28 days.')
  })

  it('a habit that has not moved says so, without a saving', () => {
    const w = render([trial({
      finding_id: 'turn-churn', ready: true, settled_days: 20, verdict: 'not-moved',
      measure: { label: 'Turns per task', unit: 'count', better: 'down', before: 6, after: 5.9 },
    })])
    expect(w.get('[data-testid="trial-measure-turn-churn"]').text()).toBe('Turns per task: 6.0 → 5.9')
    expect(w.get('[data-testid="trial-verdict-turn-churn"]').text()).toBe("It hasn't moved yet.")
  })

  it('with no usage on one side it says there is not enough to compare', () => {
    const w = render([trial({ ready: true, settled_days: 14 })])
    expect(w.find('[data-testid="trial-nodata-frontier-overreliance"]').exists()).toBe(true)
  })

  it('Stop trying asks to stop that trial, and is disabled while it runs', async () => {
    const w = render([trial({})])
    await w.get('[data-testid="trial-stop-frontier-overreliance"]').trigger('click')
    expect(w.emitted('stop')).toEqual([['frontier-overreliance']])
    expect(render([trial({})], 'frontier-overreliance').get('[data-testid="trial-stop-frontier-overreliance"]').attributes('disabled')).toBeDefined()
  })
})
