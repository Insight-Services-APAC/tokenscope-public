// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import RecapCard, { type MonthRecapShown } from '../../../app/components/home/RecapCard.vue'
import RecapLine from '../../../app/components/home/RecapLine.vue'
import WorklistOffer from '../../../app/components/home/WorklistOffer.vue'

const stubs = {
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiButton: { props: ['to'], template: '<a v-if="to" :href="to" v-bind="$attrs"><slot /></a><button v-else v-bind="$attrs"><slot /></button>' },
}

const recap: MonthRecapShown = {
  show: true,
  month: '2026-11',
  previous_month: '2026-10',
  first_view: true,
  total_usd: '4812.40',
  previous_total_usd: '6090.00',
  change_pct: -0.2098,
  thin: false,
  habits: [
    { id: 'on-project', share: 0.84, previous_share: 0.7 },
    { id: 'cache-reuse', share: 0.58, previous_share: 0.31 },
    { id: 'right-sized', share: 0.18, previous_share: 0.18 },
  ],
  tone: 'good',
  sentence: 'You spent $4,812 on AI tools and got more out of it: two of your three habits improved.',
  experiments: [
    { id: 'frontier-overreliance', text: 'When a task is a routine edit or review, start it on a lighter model.', href: '/usage/playbook#R1', savings_usd: '610.40' },
    { id: 'cache-write-churn', text: 'When you switch to an unrelated task, start it with /clear.', href: '/usage/playbook#R6', savings_usd: null },
  ],
}

const card = (r: Partial<MonthRecapShown> = {}, firstName = 'Alex', error: string | null = null) =>
  mount(RecapCard, { props: { recap: { ...recap, ...r }, firstName, error }, global: { stubs } })

describe('RecapCard: the month review', () => {
  it('greets by first name, leads with what improved and shows the three habits against the month before', () => {
    const w = card()
    expect(w.get('[data-testid="recap-title"]').text()).toBe('Hey Alex, November was a good month')
    expect(w.text()).toContain('Your November')
    expect(w.get('[data-testid="recap-sentence"]').text()).toBe(recap.sentence)
    const onProject = w.get('[data-testid="recap-habit-on-project"]').text()
    expect(onProject).toContain('Counted on a project')
    expect(onProject).toContain('84%')
    expect(onProject).toContain('from 70% in October')
    expect(w.get('[data-testid="recap-trend-on-project"]').text()).toBe('↑')
    expect(w.get('[data-testid="recap-habit-right-sized"]').text()).toContain('of spend on lighter models, same as October')
    expect(w.get('[data-testid="recap-trend-right-sized"]').text()).toBe('→')
  })

  it('puts no dollar figure on any habit, and keeps the private footer', () => {
    const w = card()
    expect(w.get('[data-testid="recap-habits"]').text()).not.toContain('$')
    expect(w.get('[data-testid="recap-footer"]').text()).toBe("Only you see this. It's about value for money, never about using less.")
  })

  it('offers one experiment with its saving and playbook link, and Another idea swaps in the next one', async () => {
    const w = card()
    expect(w.get('[data-testid="recap-experiment"]').text()).toContain('Your experiment for December')
    expect(w.get('[data-testid="recap-experiment-text"]').text()).toContain('Worth about $610 a month.')
    expect(w.get('[data-testid="recap-show-how"]').attributes('href')).toBe('/usage/playbook#R1')
    await w.get('[data-testid="recap-another"]').trigger('click')
    expect(w.get('[data-testid="recap-experiment-text"]').text()).toContain('/clear')
    expect(w.get('[data-testid="recap-experiment-text"]').text()).not.toContain('Worth about')
    expect(w.get('[data-testid="recap-show-how"]').attributes('href')).toBe('/usage/playbook#R6')
  })

  it('says keep going when there is nothing to change, and has no Another idea with one experiment', () => {
    expect(card({ experiments: [] }).get('[data-testid="recap-keep-going"]').text()).toBe("Nothing to change. Keep doing what you're doing.")
    expect(card({ experiments: [recap.experiments[0]!] }).find('[data-testid="recap-another"]').exists()).toBe(false)
  })

  it('headlines follow the habits: steady with none worse, plain with one worse, and Hey there with no name', () => {
    expect(card({ tone: 'steady' }, '').get('[data-testid="recap-title"]').text()).toBe('Hey there, November was a steady month')
    const w = card({ tone: 'plain', habits: [{ id: 'on-project', share: 0.61, previous_share: 0.7 }] })
    expect(w.get('[data-testid="recap-title"]').text()).toBe("Hey Alex, here's your November")
    expect(w.get('[data-testid="recap-trend-on-project"]').text()).toBe('↓')
  })

  it('a first month shows habits without arrows; a thin month only the greeting and the sentence', () => {
    const first = card({ tone: 'first', habits: [{ id: 'on-project', share: 0.5, previous_share: null }] })
    expect(first.get('[data-testid="recap-title"]').text()).toBe("Hey Alex, here's your first month")
    expect(first.get('[data-testid="recap-habit-on-project"]').text()).toContain('50%')
    expect(first.find('[data-testid="recap-trend-on-project"]').exists()).toBe(false)
    const thin = card({ thin: true, habits: [], experiments: [] })
    expect(thin.find('[data-testid="recap-habits"]').exists()).toBe(false)
    expect(thin.find('[data-testid="recap-experiment"]').exists()).toBe(false)
    expect(thin.find('[data-testid="recap-sentence"]').exists()).toBe(true)
  })

  it('leaves out a habit with no data, emits dismiss and shows a dismiss error', async () => {
    const w = card({ habits: [recap.habits[0]!] }, 'Alex', 'Could not dismiss the recap')
    expect(w.find('[data-testid="recap-habit-cache-reuse"]').exists()).toBe(false)
    await w.get('[data-testid="recap-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
    expect(w.get('[data-testid="recap-error"]').text()).toBe('Could not dismiss the recap')
  })
})

describe('RecapLine: later visits', () => {
  it('says the month in one line and offers the review and Dismiss', async () => {
    const w = mount(RecapLine, { props: { recap }, global: { stubs } })
    expect(w.get('[data-testid="recap-line-text"]').text()).toBe('November: a good month, 2 of 3 habits up')
    await w.get('[data-testid="recap-line-expand"]').trigger('click')
    await w.get('[data-testid="recap-line-dismiss"]').trigger('click')
    expect(w.emitted('expand')).toHaveLength(1)
    expect(w.emitted('dismiss')).toHaveLength(1)
  })
  it('names a first month and a month with nothing up plainly', () => {
    const first = mount(RecapLine, { props: { recap: { ...recap, tone: 'first', habits: [] } }, global: { stubs } })
    expect(first.get('[data-testid="recap-line-text"]').text()).toBe('November: your first month')
    const steady = mount(RecapLine, { props: { recap: { ...recap, tone: 'steady', habits: [recap.habits[2]!] } }, global: { stubs } })
    expect(steady.get('[data-testid="recap-line-text"]').text()).toBe('November: a steady month')
  })
})

describe('WorklistOffer: the states', () => {
  const offer = (p: { projectCount: number; hasDefaultProject: boolean | null }) =>
    mount(WorklistOffer, { props: p, global: { stubs } })

  it('offers a default project when there is none, and never a repo tag (that tag is local and not recorded)', () => {
    const w = offer({ projectCount: 2, hasDefaultProject: false })
    expect(w.find('[data-testid="worklist-offer-default"]').text()).toBe('Set a default project')
    expect(w.text()).not.toContain('repo')
    expect(w.findAll('a')).toHaveLength(1)
  })

  it('says nothing for a person with no projects', () => {
    expect(offer({ projectCount: 0, hasDefaultProject: false }).find('[data-testid="worklist-offer"]').exists()).toBe(false)
  })

  it('says nothing when a default project is set, or it is unknown or off on this install', () => {
    expect(offer({ projectCount: 3, hasDefaultProject: true }).find('[data-testid="worklist-offer"]').exists()).toBe(false)
    expect(offer({ projectCount: 3, hasDefaultProject: null }).find('[data-testid="worklist-offer"]').exists()).toBe(false)
  })
})
