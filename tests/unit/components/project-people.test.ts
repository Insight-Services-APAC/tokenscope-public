// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref, toValue } from 'vue'
import ProjectPeople, { type PersonRow } from '../../../app/components/projects/ProjectPeople.vue'
import MoreMenu from '../../../app/components/projects/MoreMenu.vue'
import type { BudgetSpendLine, BudgetSpendLinesResponse } from '../../../shared/usage/budget-spend-lines'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const row = (n: number, over: Partial<PersonRow> = {}): PersonRow => ({ id: U(n), name: `Person ${n}`, usd: `${100 - n}.25`, facts: [`${n} active days`], opens: true, ...over })

const act = (activity: string | null, usd: string, unpriced = false) => ({ activity, cost_usd: usd, exact_usd: `${usd}0000`, unpriced })
const line = (n: number, over: Partial<BudgetSpendLine> = {}): BudgetSpendLine => ({
  kind: 'session', session_id: `s${n}`, key: `s${n}`, teammate_id: U(1), display_name: 'Person 1',
  tool: 'claude-code', tool_label: 'Claude Code', source: 'session-telemetry', source_label: 'Session',
  first_at: `2026-05-${10 + n}T00:00:00Z`, last_at: `2026-05-${10 + n}T02:00:00Z`, day: null, surface: null, surface_label: null,
  cost_usd: '10.10', exact_usd: '10.100000', unpriced: false, under_cent: false, tokens: 90000, lifetime_cost_usd: '10.10', lifetime_unpriced: false, activities: [act('feature-dev', '10.10')],
  bases: [{ basis: 'person-tag', cost_usd: '10.10' }], how: 'Tagged by the person',
  ...over,
})
const body = (lines: BudgetSpendLine[], over: Partial<BudgetSpendLinesResponse> = {}): BudgetSpendLinesResponse => ({
  project: { id: U(9), code: 'P', display_name: 'P' }, window: { from: '2026-05-01', to: '2026-05-31', is_month: true, month: '2026-05' },
  lines, more: false, limit: 500, total_usd: '70.70', total_unpriced: false, listed_usd: '70.70', viewer: 'manager', ...over,
})

let answer: BudgetSpendLinesResponse | null = null
let failure: unknown = null
const refresh = vi.fn()
const asked = vi.fn()

beforeEach(() => {
  answer = body([line(1)])
  failure = null
  refresh.mockClear()
  asked.mockClear()
  vi.stubGlobal('useLazyFetch', (url: () => string, opts: { query: unknown }) => {
    asked(toValue(url), toValue(opts.query as never))
    return { data: ref(answer), error: ref(failure), pending: ref(false), refresh }
  })
})
afterEach(() => vi.unstubAllGlobals())

const mountIt = (rows: PersonRow[], slots: Record<string, string> = {}, attachTo?: HTMLElement, props: { restAmount?: { cost_usd: string; lower_bound?: true } | null } = {}) =>
  mount(ProjectPeople, {
    ...(attachTo ? { attachTo } : {}),
    props: { title: 'Who and what: people', rows, base: '/api/v1/me/projects/P', windowQuery: { month: '2026-05' }, ...props },
    slots,
    global: { stubs: { UiCard: { template: '<div><slot /></div>' }, DrillName: { props: ['label'], template: '<a>{{ label }}</a>' } } },
  })
const listed = (w: ReturnType<typeof mountIt>) => w.findAll('[data-testid^="person-9a1e"]').length

describe('the people on a project', () => {
  it('reads a person\'s sessions only when their row is opened, for that person and the page\'s days', async () => {
    const w = mountIt([row(1), row(2)])
    expect(asked).not.toHaveBeenCalled()
    const toggle = w.get(`[data-testid="person-toggle-${U(1)}"]`)
    expect(toggle.attributes('aria-expanded')).toBe('false')
    await toggle.trigger('click')
    expect(asked).toHaveBeenCalledTimes(1)
    expect(asked).toHaveBeenCalledWith('/api/v1/me/projects/P/spend-lines', { month: '2026-05', person: U(1) })
    expect(toggle.attributes('aria-expanded')).toBe('true')
    await toggle.trigger('click')
    expect(w.find('[data-testid="person-lines"]').exists()).toBe(false)
  })

  it('a row the viewer may not open is text, with no button', () => {
    const w = mountIt([row(1, { opens: false })])
    expect(w.get(`[data-testid="person-${U(1)}"]`).text()).toContain('Person 1')
    expect(w.find(`[data-testid="person-toggle-${U(1)}"]`).exists()).toBe(false)
  })

  it('lists up to eight whole, with nothing to find or unfold', () => {
    const w = mountIt(Array.from({ length: 8 }, (_, i) => row(i + 1)))
    expect(listed(w)).toBe(8)
    expect(w.find('[data-testid="people-find"]').exists()).toBe(false)
    expect(w.find('[data-testid="people-more"]').exists()).toBe(false)
  })

  it('a long list shows five and what the rest cost to the cent, then all of them', async () => {
    const w = mountIt(Array.from({ length: 30 }, (_, i) => row(i + 1)), {}, undefined, { restAmount: { cost_usd: '2056.25' } })
    expect(listed(w)).toBe(5)
    expect(w.get('[data-testid="people-more"]').text()).toContain('25 more people')
    expect(w.get('[data-testid="people-more"]').text()).toContain('$2,056.25')
    await w.get('[data-testid="people-more"]').trigger('click')
    expect(listed(w)).toBe(30)
  })

  it('the line for the rest says what the server states, a floor when it is one, and Unknown for nothing known', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(i + 1))
    const more = (restAmount: { cost_usd: string; lower_bound?: true }) => mountIt(rows, {}, undefined, { restAmount }).get('[data-testid="people-more"]').text()
    expect(more({ cost_usd: '2056.22' })).toMatch(/people\$2,056\.22$/)
    expect(more({ cost_usd: '2056.22', lower_bound: true })).toContain('at least $2,056.22')
    expect(more({ cost_usd: '0.00', lower_bound: true })).toContain('Unknown')
  })

  it('the keyboard lands on the first row that "more" and "earlier" add', async () => {
    answer = body(Array.from({ length: 7 }, (_, i) => line(i + 1)))
    const w = mountIt(Array.from({ length: 30 }, (_, i) => row(i + 1)), {}, document.body)
    await w.get('[data-testid="people-more"]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.getAttribute('data-testid')).toBe(`person-toggle-${U(6)}`)
    await w.get(`[data-testid="person-toggle-${U(1)}"]`).trigger('click')
    await w.get('[data-testid="person-lines-earlier"]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(w.findAll('[data-testid="spend-line-session"]')[5]!.element)
    w.unmount()
  })

  it('a person with unpriced usage reads "at least", or Unknown when nothing of it is known; the others stay exact', () => {
    const w = mountIt([row(1), row(2, { usd: '0.00', floor: true }), row(3, { floor: true }), row(4, { usd: '0.00' })])
    const text = (n: number) => w.get(`[data-testid="person-${U(n)}"]`).text()
    expect(text(1)).toContain('$99.25')
    expect(text(1)).not.toContain('at least')
    expect(text(2)).toContain('Unknown')
    expect(text(3)).toContain('at least $97.25')
    expect(text(4)).toContain('$0.00')
  })

  it('an opened person is read again as a new list when the period changes, so no old session stands under a new amount', async () => {
    const w = mountIt([row(1)])
    await w.get(`[data-testid="person-toggle-${U(1)}"]`).trigger('click')
    const before = w.get('[data-testid="person-lines"]').element
    await w.setProps({ windowQuery: { month: '2026-04' } })
    expect(asked).toHaveBeenCalledTimes(2)
    expect(w.get('[data-testid="person-lines"]').element).not.toBe(before)
  })

  it('finds a person below the first five, finds the viewer by their own name, and says when nobody matches', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(i + 1))
    rows[28] = row(29, { name: 'You', alias: 'Priya Nair' })
    const w = mountIt(rows)
    await w.get('[data-testid="people-find"]').setValue('priya')
    expect(listed(w)).toBe(1)
    expect(w.text()).toContain('You')
    expect(w.find('[data-testid="people-more"]').exists()).toBe(false)
    await w.get('[data-testid="people-find"]').setValue('zzz')
    expect(w.get('[data-testid="people-none"]').text()).toBe('Nobody listed here has that name.')
  })
})

describe('one person\'s sessions', () => {
  const opened = async () => {
    const w = mountIt([row(1)])
    await w.get(`[data-testid="person-toggle-${U(1)}"]`).trigger('click')
    return w
  }

  it('a session and a provider-billed day each say what they were and how they got here', async () => {
    answer = body([
      line(1, { lifetime_cost_usd: '365.00', activities: [act('feature-dev', '9.10'), act('debugging', '1.00')] }),
      line(2, { kind: 'source-day', tool_label: 'Copilot', surface: 'code-review', surface_label: 'Code review', first_at: null, last_at: null, day: '2026-05-10',
        activities: [act(null, '10.10')], how: "GitHub's usage report" }),
    ])
    const w = await opened()
    const session = w.get('[data-testid="spend-line-session"]')
    expect(session.text()).toContain('feature-dev $9.10, debugging $1')
    expect(session.get('[data-testid="spend-line-lifetime"]').text()).toContain('$365')
    const day = w.get('[data-testid="spend-line-source-day"]')
    expect(day.text()).toContain('10 May')
    expect(day.text()).toContain('Copilot (Code review)')
    expect(day.text()).toContain('Kind of work not given')
    expect(day.text()).toContain("GitHub's usage report")
    expect(day.find('[data-testid="spend-line-lifetime"]').exists()).toBe(false)
  })

  it('shows the newest five, then how many are earlier and what they cost', async () => {
    answer = body(Array.from({ length: 7 }, (_, i) => line(i + 1)))
    const w = await opened()
    expect(w.findAll('[data-testid="spend-line-session"]')).toHaveLength(5)
    const earlier = w.get('[data-testid="person-lines-earlier"]')
    expect(earlier.text()).toContain('2 earlier')
    expect(earlier.text()).toContain('$20.20')
    await earlier.trigger('click')
    expect(w.findAll('[data-testid="spend-line-session"]')).toHaveLength(7)
  })

  describe('with usage that has no price', () => {
    const none = { cost_usd: '0.00', exact_usd: '0.000000', unpriced: true, lifetime_cost_usd: '0.00', lifetime_unpriced: true, activities: [act(null, '0.00', true)] }
    const tiny = { cost_usd: '0.00', exact_usd: '0.004000', under_cent: true, lifetime_cost_usd: '0.00', activities: [{ ...act(null, '0.00'), exact_usd: '0.004000' }] }
    const texts = (w: Awaited<ReturnType<typeof opened>>) => w.findAll('[data-testid="spend-line-session"]').map((l) => l.text())

    it('a line says at least, Unknown or under $0.01, and never $0.00', async () => {
      answer = body([
        line(1, { cost_usd: '4.10', exact_usd: '4.109000', unpriced: true, lifetime_cost_usd: '9.20', lifetime_unpriced: true, activities: [act('feature-dev', '4.10'), act('debugging', '0.00', true)] }),
        line(2, none),
        line(3, tiny),
      ])
      const [part, unknown, small] = texts(await opened())
      expect(part).toContain('at least $4.10')
      expect(part).toContain('feature-dev $4.10, debugging Unknown')
      expect(part).toContain('at least $9.20 here in all')
      expect(unknown).toContain('Unknown')
      expect(small).toContain('under $0.01')
      expect(`${part}${unknown}${small}`).not.toContain('$0.00')
    })

    it('a Copilot day split in three shows the cents the server cut, which add up to the day', async () => {
      const part = (n: number, cost_usd: string) => line(n, { kind: 'source-day', session_id: null, cost_usd, exact_usd: '0.333333', lifetime_cost_usd: cost_usd })
      answer = body([part(1, '0.34'), part(2, '0.33'), part(3, '0.33')])
      expect((await opened()).findAll('[data-testid="spend-line-source-day"]').map((r) => r.text()).map((t) => t.match(/\$[\d.]+/)![0])).toEqual(['$0.34', '$0.33', '$0.33'])
    })

    it('a session priced in this period and unpriced before it says its whole cost is a floor', async () => {
      answer = body([line(1, { lifetime_unpriced: true })])
      expect(texts(await opened())[0]).toContain('at least $10.10 here in all')
    })

    it('the earlier sum is a floor cut from the exact amounts, and several amounts under a cent add up', async () => {
      const five = Array.from({ length: 5 }, (_, i) => line(i + 1))
      const earlier = async (rest: BudgetSpendLine[]) => {
        answer = body([...five, ...rest])
        return (await opened()).get('[data-testid="person-lines-earlier"]').text()
      }
      expect(await earlier([line(6, none), line(7, { cost_usd: '4.11', exact_usd: '4.109000' })])).toContain('at least $4.10')
      expect(await earlier([line(6, tiny), line(7, tiny)])).toContain('$0.01')
      expect(await earlier([line(6, tiny), line(7, tiny)])).not.toContain('under')
      expect(await earlier([line(6, tiny)])).toContain('under $0.01')
      expect(await earlier([line(6, { cost_usd: '0.01', exact_usd: '0.015000' })])).toContain('$0.01')
    })

    it.each([
      [300, '0.00', '0.004000', '$1.20'],
      [300, '0.01', '0.006000', '$1.80'],
    ])('%i sessions stated as %s that cost %s each add up to %s, from the exact amounts', async (n, cost_usd, exact_usd, text) => {
      const zero = line(0, { cost_usd: '0.00', exact_usd: '0.000000' })
      const many = Array.from({ length: n }, (_, i) => line(i + 6, { cost_usd, exact_usd, under_cent: cost_usd === '0.00' }))
      answer = body([...Array.from({ length: 5 }, (_, i) => ({ ...zero, key: `z${i}` })), ...many], { more: true, listed_usd: '9.99', total_usd: text.slice(1) })
      const w = await opened()
      expect(w.get('[data-testid="person-lines-earlier"]').text()).toContain(text)
      expect(w.get('[data-testid="person-lines-more"]').text()).toContain(`${text} of ${text}`)
    })

    it('a cut list states a floor for what is listed and for the whole', async () => {
      answer = body([line(1, none), line(2)], { more: true, listed_usd: '10.10', total_usd: '99.99', total_unpriced: true })
      expect((await opened()).get('[data-testid="person-lines-more"]').text()).toContain('at least $10.10 of at least $99.99')
    })
  })

  it('says so when the list is cut, is empty, or failed, and can try again', async () => {
    answer = body([line(1)], { more: true, listed_usd: '10.10', total_usd: '99.99' })
    expect((await opened()).get('[data-testid="person-lines-more"]').text()).toContain('$10.10 of $99.99')
    answer = body([])
    expect((await opened()).get('[data-testid="person-lines"]').text()).toContain('No sessions or provider-reported days')
    answer = null
    failure = { statusCode: 500 }
    const w = await opened()
    await w.get('[data-testid="person-lines-error"] button').trigger('click')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('More', () => {
  it('opens and closes with its button, and Escape closes it and gives focus back', async () => {
    const w = mount(MoreMenu, { slots: { default: '<a href="#" data-testid="inside">Print</a>' }, attachTo: document.body })
    const button = w.get('[data-testid="project-more"]')
    expect(w.find('[data-testid="inside"]').exists()).toBe(false)
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    expect(w.get('[data-testid="project-more-panel"]').attributes('id')).toBe(button.attributes('aria-controls'))
    await w.get('[data-testid="inside"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(w.find('[data-testid="inside"]').exists()).toBe(false)
    expect(document.activeElement).toBe(button.element)
    w.unmount()
  })
})
