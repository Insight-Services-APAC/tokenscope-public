// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import UnitOpening from '../../../app/components/ai-budget/UnitOpening.vue'

const head = {
  unitId: 'u', unitName: 'Unit A', month: '2026-11', today: '2026-11-20', settledThrough: '2026-11-19', sentence: 'Sentence.', chartSentence: 'Chart.',
  budgetUsd: null, spentUsd: 0, forecastUsd: null, passesBudgetOn: null, days: [], lastMonthCumulative: [], byTool: [], notes: [],
}
const detail = {
  unitId: 'u', needs: [], canAct: false, canSeeLimits: false,
  changes: {
    sentence: '', window: null, usageSentence: '1 change stand out in usage.',
    movers: [{ kind: 'tool', key: 'github', deltaUsd: 900, nowUsd: 1, thenUsd: 1, line: '+$900 in GitHub Copilot.', projectId: null, managers: [] }],
    usageMovers: [{ kind: 'project', key: 'p', deltaUsd: 400, nowUsd: 1, thenUsd: 1, line: '+$400 on project Kestrel.', projectId: 'p', managers: [] }],
  },
}

describe('what changed', () => {
  it('shows each signed amount once', async () => {
    vi.stubGlobal('$fetch', (url: string) => Promise.resolve(url.endsWith('/detail') ? detail : head))
    const w = mount(UnitOpening, { props: { unitId: 'u' }, global: { stubs: { UnitForecastChart: true, UiButton: true, NuxtLink: true } } })
    await flushPromises()
    const text = w.find('[data-testid="unit-changes"]').text()
    expect(text.match(/\+\$900/g)).toHaveLength(1)
    vi.unstubAllGlobals()
  })
})

describe('project and model changes sit under their own heading', () => {
  it('names them apart from the tool list', async () => {
    vi.stubGlobal('$fetch', (url: string) => Promise.resolve(url.endsWith('/detail') ? detail : head))
    const w = mount(UnitOpening, { props: { unitId: 'u' }, global: { stubs: { UnitForecastChart: true, UiButton: true, NuxtLink: true } } })
    await flushPromises()
    const usage = w.find('[data-testid="unit-usage-changes"]')
    expect(usage.text()).toContain('Where the usage of the people in this unit moved, wherever it is tagged (without Microsoft 365 Copilot)')
    expect(usage.text()).toContain('+$400 on project Kestrel.')
    expect(w.find('[data-testid="unit-changes"]').text()).toContain('What changed since last month')
    vi.unstubAllGlobals()
  })
})

describe('the tool changes carry no bill wording', () => {
  it('shows one heading and no note about monthly bills', async () => {
    vi.stubGlobal('$fetch', (url: string) => Promise.resolve(url.endsWith('/detail') ? detail : head))
    const w = mount(UnitOpening, { props: { unitId: 'u' }, global: { stubs: { UnitForecastChart: true, UiButton: true, NuxtLink: true } } })
    await flushPromises()
    expect(w.find('[data-testid="unit-changes-heading"]').text()).toBe('What changed since last month')
    expect(w.find('[data-testid="unit-bill-note"]').exists()).toBe(false)
    expect(w.find('[data-testid="unit-opening"]').text()).not.toMatch(/\bbills?\b/i)
    vi.unstubAllGlobals()
  })
})

describe('a head without its chart data', () => {
  it('shows the error line instead of throwing', async () => {
    const partial: Partial<typeof head> = { ...head }
    delete partial.days
    vi.stubGlobal('$fetch', (url: string) => Promise.resolve(url.endsWith('/detail') ? detail : partial))
    const w = mount(UnitOpening, { props: { unitId: 'u' }, global: { stubs: { UnitForecastChart: true, UiButton: true, NuxtLink: true } } })
    await flushPromises()
    expect(w.find('[role="alert"]').text()).toBe('The forecast for this unit could not be loaded.')
    vi.unstubAllGlobals()
  })
})

describe('why the unit moved, and the billable share', () => {
  const split = {
    peopleThen: 5, peopleNow: 6, thenUsd: 50, nowUsd: 180, totalUsd: 130, basis: 'Basis.',
    sentence: 'The change of +$130.00 splits into +$10.00 from people, +$60.00 from use per person and +$60.00 from price per token.',
    parts: [
      { key: 'people', label: 'People', usd: 10, detail: '6 people used AI, was 5' },
      { key: 'use', label: 'Use per person', usd: 60, detail: '100% more use per person' },
      { key: 'mix', label: 'Price per token', usd: -60, detail: '$15,000.00 per million tokens, was $10,000.00. Moves with the models used and how much context is reused' },
    ],
  }
  const billable = {
    month: '2026-11', throughDay: '2026-11-19', basis: 'Basis of the share.',
    sentence: "50% of this unit's spend so far this month to 19 Nov is on billable projects: $90 of $180.",
    months: ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'].map((month, i) => ({ month, billableUsd: 1, totalUsd: 2, share: i === 5 ? 0.5 : 0.4, partial: i === 5, incomplete: false })),
  }
  const stubs = { UnitForecastChart: true, UiButton: true, NuxtLink: true }
  const open = async (h: unknown, d: unknown) => {
    vi.stubGlobal('$fetch', (url: string) => Promise.resolve(url.endsWith('/detail') ? d : h))
    const w = mount(UnitOpening, { props: { unitId: 'u' }, global: { stubs } })
    await flushPromises()
    return w
  }

  it('draws the bar with each part as text and the total, and the three parts add up on screen', async () => {
    const w = await open(head, { ...detail, changes: { ...detail.changes, split } })
    const box = w.find('[data-testid="unit-change-split"]')
    expect(box.exists()).toBe(true)
    expect(box.find('[data-testid="unit-change-split-bar"]').attributes('aria-label')).toBe(split.sentence)
    expect(box.find('[data-testid="unit-change-split-usd-people"]').text()).toContain('+$10.00')
    expect(box.find('[data-testid="unit-change-split-usd-mix"]').text()).toContain('−$60.00')
    expect(box.find('[data-testid="unit-change-split-usd-mix"]').text()).toContain('saves cost')
    expect(box.find('[data-testid="unit-change-split-total"]').text()).toBe('+$130.00')
    expect(box.find('[data-testid="unit-change-split-seg-mix"]').exists()).toBe(true)
    vi.unstubAllGlobals()
  })

  it('is hidden when the split is null or absent', async () => {
    for (const changes of [{ ...detail.changes, split: null }, detail.changes]) {
      const w = await open(head, { ...detail, changes })
      expect(w.find('[data-testid="unit-change-split"]').exists()).toBe(false)
      vi.unstubAllGlobals()
    }
  })

  it('shows the billable headline with six months, this month hatched and said as so far', async () => {
    const w = await open({ ...head, billable }, detail)
    const box = w.find('[data-testid="unit-billable"]')
    expect(box.find('[data-testid="unit-billable-sentence"]').text()).toContain('50% of this unit')
    expect(box.findAll('rect[data-testid^="unit-billable-bar-"]')).toHaveLength(6)
    expect(box.find('[data-testid="unit-billable-bar-2026-11"]').attributes('data-partial')).toBe('true')
    expect(box.find('[data-testid="unit-billable-bar-2026-10"]').attributes('data-partial')).toBe('false')
    expect(box.find('[data-testid="unit-billable-trend-text"]').text()).toContain('Nov so far: 50%')
    expect(box.find('[data-testid="unit-billable-trend"] svg').attributes('aria-label')).toContain('Oct: 40%')
    expect(w.find('[data-testid="unit-opening"]').text()).not.toMatch(/\bbills?\b/i)
    vi.unstubAllGlobals()
  })

  it('hides the headline without a billable figure', async () => {
    const w = await open(head, detail)
    expect(w.find('[data-testid="unit-billable"]').exists()).toBe(false)
    vi.unstubAllGlobals()
  })
})
