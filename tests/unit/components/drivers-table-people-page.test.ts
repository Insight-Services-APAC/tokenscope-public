// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DriversTable from '../../../app/components/reporting/DriversTable.vue'
import type { DriverRow, PeoplePageMeta } from '#shared/reports/types'

function people(n: number, from = 0): DriverRow[] {
  return Array.from({ length: n }, (_, i) => ({
    key: `p${from + i}`,
    label: `Person ${from + i}`,
    usd: 10,
    sharePct: 0.001,
    spendClass: 'indicative' as const,
  }))
}

function meta(over: Partial<PeoplePageMeta> = {}): PeoplePageMeta {
  return { total: 1027, totalUsd: 10_270, matched: 1027, restUsd: 10_020, nextCursor: 'c1', ...over }
}

function mountList(props: Record<string, unknown>) {
  return mount(DriversTable, {
    attachTo: document.body,
    props: { denominatorLabel: 'region usage', headlineUsd: 10_270, rows: people(25), people: meta(), ...props },
  })
}

describe('a paged people list, unsearched', () => {
  it('opens on "Top 25 of 1,027 people" with a search box and a "more people" row that foots', () => {
    const w = mountList({})
    expect(w.find('[data-testid="people-count"]').text()).toBe('Top 25 of 1,027 people')
    expect(w.find('[data-testid="people-count"]').attributes('aria-live')).toBe('polite')
    expect(w.find('label').text()).toBe('Find a person')
    const more = w.find('[data-testid="people-more-row"]')
    expect(more.find('th[scope="row"]').text()).toBe('1,002 more people')
    expect(more.find('[data-testid="people-more-usd"]').text()).toBe('$10,020.00')
    expect(more.find('a').exists()).toBe(false)
    expect(more.find('[role="img"]').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-sumback"]').attributes('data-mismatch')).toBe('false')
    expect(w.find('[data-testid="people-more"]').text()).toBe('Show 50 more')
  })

  it('goes red when loaded + "more people" is not the headline', () => {
    const w = mountList({ people: meta({ restUsd: 9_000 }) })
    expect(w.find('[data-testid="drivers-sumback"]').attributes('data-mismatch')).toBe('true')
  })

  it('says "Showing 75 of" after loading more, "1 more person" in the singular, and ends with no button', async () => {
    const w = mountList({ rows: people(75), people: meta({ restUsd: 9_520 }) })
    expect(w.find('[data-testid="people-count"]').text()).toBe('Showing 75 of 1,027 people')
    await w.setProps({ rows: people(1026), people: meta({ restUsd: 10, nextCursor: 'c9' }) })
    expect(w.find('[data-testid="people-more-row"] th').text()).toBe('1 more person')
    await w.setProps({ rows: people(1027), people: meta({ restUsd: 0, nextCursor: null }) })
    expect(w.find('[data-testid="people-more-row"]').exists()).toBe(false)
    expect(w.find('[data-testid="people-more"]').exists()).toBe(false)
  })

  it('a list of 25 or fewer is "7 people", with no search box', () => {
    const w = mountList({ rows: people(7), headlineUsd: 70, people: meta({ total: 7, matched: 7, totalUsd: 70, restUsd: 0, nextCursor: null }) })
    expect(w.find('[data-testid="people-count"]').text()).toBe('7 people')
    expect(w.find('[data-testid="people-search"]').exists()).toBe(false)
    expect(w.find('[data-testid="people-more-row"]').exists()).toBe(false)
  })

  it('"Show 50 more" emits, and focus moves to the first new row when it lands', async () => {
    const w = mountList({})
    await w.find('[data-testid="people-more"]').trigger('click')
    expect(w.emitted('more')).toHaveLength(1)
    await w.setProps({ rows: [...people(25), ...people(50, 25)], people: meta({ restUsd: 9_520 }) })
    await new Promise((r) => setTimeout(r, 0))
    const focused = document.activeElement as HTMLElement | null
    expect(focused?.closest('tr')?.getAttribute('data-row-index')).toBe('25')
    w.unmount()
  })

  it('typing in the search box emits the text', async () => {
    const w = mountList({})
    await w.find('[data-testid="people-search"]').setValue('ann')
    expect(w.emitted('update:peopleSearch')?.at(-1)).toEqual(['ann'])
  })
})

describe('a paged people list, searched', () => {
  it('says "12 of 1,027 people match" with no "more people" row and no check row', () => {
    const w = mountList({ rows: people(12), peopleSearch: 'ann', people: meta({ matched: 12, restUsd: null, nextCursor: null }) })
    expect(w.find('[data-testid="people-count"]').text()).toBe('12 of 1,027 people match')
    expect(w.find('[data-testid="people-more-row"]').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-sumback"]').exists()).toBe(false)
  })

  it('a search matching more than 25 still offers "Show 50 more"', () => {
    const w = mountList({ rows: people(25), peopleSearch: 'a', people: meta({ matched: 300, restUsd: null, nextCursor: 'c2' }) })
    expect(w.find('[data-testid="people-more"]').exists()).toBe(true)
    expect(w.find('[data-testid="people-more-row"]').exists()).toBe(false)
  })

  it('no match says so and offers to clear the search', async () => {
    const w = mountList({ rows: [], peopleSearch: 'zzz', people: meta({ matched: 0, restUsd: null, nextCursor: null }) })
    expect(w.find('[data-testid="people-count"]').text()).toContain('No people match')
    expect(w.find('[data-testid="drivers-empty"]').exists()).toBe(false)
    await w.find('[data-testid="people-search-clear"]').trigger('click')
    expect(w.emitted('update:peopleSearch')?.at(-1)).toEqual([''])
  })
})

describe('a search that has not answered yet, and failures', () => {
  it('while a search is pending the list says so, is busy, and offers no "Show 50 more"', () => {
    const w = mountList({ peopleSearch: 'ann', peopleStale: true })
    expect(w.find('[data-testid="people-count"]').text()).toBe('Finding people…')
    expect(w.find('table').attributes('aria-busy')).toBe('true')
    expect(w.find('[data-testid="people-more"]').exists()).toBe(false)
  })

  it('a failed search says the list is from before it, and "Try again" emits retry', async () => {
    const w = mountList({ peopleSearch: 'ann', peopleStale: true, peopleError: true })
    expect(w.find('[data-testid="people-error"]').text()).toContain('from before your search')
    await w.find('[data-testid="people-retry"]').trigger('click')
    expect(w.emitted('retry')).toHaveLength(1)
  })

  it('a failed "Show 50 more" cancels the focus move, so a later list does not grab focus', async () => {
    const w = mountList({})
    await w.find('[data-testid="people-more"]').trigger('click')
    await w.setProps({ peopleError: true })
    const box = w.find('[data-testid="people-search"]').element as HTMLInputElement
    box.focus()
    await w.setProps({ peopleError: false, rows: [...people(25), ...people(50, 25)], people: meta({ restUsd: 9_520 }) })
    await new Promise((r) => setTimeout(r, 0))
    expect(document.activeElement).toBe(box)
    w.unmount()
  })
})

describe('a list that is not paged', () => {
  it('renders none of it', () => {
    const w = mount(DriversTable, {
      props: { denominatorLabel: 'x', headlineUsd: 20, rows: people(2) },
    })
    expect(w.find('[data-testid="people-list-head"]').exists()).toBe(false)
    expect(w.find('[data-testid="people-more-row"]').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-sumback"]').attributes('data-mismatch')).toBe('false')
  })

describe('the "Show more" button names what it will load', () => {
  it('says 50 while 50 or more are left, then the number left', async () => {
    const w = mountList({ rows: people(75), people: meta({ total: 98, restUsd: 230 }) })
    expect(w.find('[data-testid="people-more"]').text()).toBe('Show 23 more')
    await w.setProps({ rows: people(97), people: meta({ total: 98, restUsd: 10 }) })
    expect(w.find('[data-testid="people-more"]').text()).toBe('Show 1 more')
    await w.setProps({ rows: people(25), people: meta() })
    expect(w.find('[data-testid="people-more"]').text()).toBe('Show 50 more')
  })

  it('counts the matches left when a search is applied', () => {
    const w = mountList({ rows: people(25), peopleSearch: 'p', people: meta({ matched: 40, restUsd: null }) })
    expect(w.find('[data-testid="people-more"]').text()).toBe('Show 15 more')
  })

  it('a search with no matches shows "No people match" only', () => {
    const w = mountList({ rows: [], peopleSearch: 'zz', people: meta({ matched: 0, restUsd: null, nextCursor: null }) })
    expect(w.find('[data-testid="people-count"]').text()).toContain('No people match')
    expect(w.find('[data-testid="people-count"]').text()).not.toContain('0 of')
  })
})
})
