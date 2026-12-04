import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import PagedPeopleControls from '../../../app/components/reporting/PagedPeopleControls.vue'
import type { PeoplePageMeta } from '#shared/reports/types'

const meta = (o: Partial<PeoplePageMeta> = {}): PeoplePageMeta => ({
  total: 1_027, totalUsd: 10_000, matched: 1_027, restUsd: 9_000, nextCursor: 'c', ...o,
})
const mountIt = (props: Record<string, unknown>) =>
  mount(PagedPeopleControls, { props: { testid: 'x', ...props }, slots: { default: '<table data-testid="the-table" />' } })

describe('PagedPeopleControls', () => {
  it('states the list, offers the search and "Show 50 more", and draws the table', async () => {
    const w = mountIt({ people: meta(), loaded: 25 })
    expect(w.find('[data-testid="x-count"]').text()).toBe('Top 25 of 1,027 people')
    expect(w.find('[data-testid="x-count"]').attributes('aria-live')).toBe('polite')
    expect(w.find('label').text()).toContain('Find a person')
    expect(w.find('[data-testid="the-table"]').exists()).toBe(true)
    await w.find('[data-testid="x-more"]').trigger('click')
    expect(w.emitted('more')).toHaveLength(1)
  })

  it('after more pages: "Showing 75 of"; at the end no button', () => {
    expect(mountIt({ people: meta(), loaded: 75 }).find('[data-testid="x-count"]').text()).toBe('Showing 75 of 1,027 people')
    expect(mountIt({ people: meta({ nextCursor: null, restUsd: 0 }), loaded: 1_027 }).find('[data-testid="x-more"]').exists()).toBe(false)
  })

  it('a search: its matches, or "No people match"; a pending one says so and offers no more', () => {
    expect(mountIt({ people: meta({ matched: 12, restUsd: null, nextCursor: null }), loaded: 12, search: 'ann' })
      .find('[data-testid="x-count"]').text()).toBe('12 of 1,027 people match')
    expect(mountIt({ people: meta({ matched: 0, restUsd: null, nextCursor: null }), loaded: 0, search: 'zz' })
      .find('[data-testid="x-count"]').text()).toBe('No people match')
    const pending = mountIt({ people: meta(), loaded: 25, search: 'b', stale: true })
    expect(pending.find('[data-testid="x-count"]').text()).toBe('Finding people…')
    expect(pending.find('[data-testid="x-more"]').exists()).toBe(false)
  })

  it('a short list: "7 people", no search box; Clear search empties the box', async () => {
    expect(mountIt({ people: meta({ total: 7, matched: 7, restUsd: 0, nextCursor: null }), loaded: 7 })
      .find('[data-testid="x-search"]').exists()).toBe(false)
    const w = mountIt({ people: meta(), loaded: 25, search: 'ann' })
    await w.find('[data-testid="x-clear"]').trigger('click')
    expect(w.emitted('update:search')).toEqual([['']])
  })

  it('a failed page or search says which, and Try again asks for a retry', async () => {
    const page = mountIt({ people: meta(), loaded: 25, failed: true })
    expect(page.find('[data-testid="x-error"]').text()).toContain('More people could not be loaded.')
    await page.find('[data-testid="x-error"] button').trigger('click')
    expect(page.emitted('retry')).toHaveLength(1)
    expect(mountIt({ people: meta(), loaded: 25, failed: true, stale: true, search: 'a' })
      .find('[data-testid="x-error"]').text()).toContain('The search could not be run')
  })

  it('without page figures, or when nothing can act, only what is true is drawn', () => {
    const none = mountIt({ people: null, loaded: 3 })
    expect(none.find('[data-testid="x-count"]').exists()).toBe(false)
    expect(none.find('[data-testid="the-table"]').exists()).toBe(true)
    const inert = mountIt({ people: meta(), loaded: 25, interactive: false })
    expect(inert.find('[data-testid="x-count"]').text()).toBe('Top 25 of 1,027 people')
    expect(inert.find('[data-testid="x-search"]').exists()).toBe(false)
    expect(inert.find('[data-testid="x-more"]').exists()).toBe(false)
  })

  it('the button names how many it will load when fewer than 50 are left', () => {
    const btn = (people: PeoplePageMeta, loaded: number, search = '') =>
      mountIt({ people, loaded, search }).find('[data-testid="x-more"]').text()
    expect(btn(meta(), 25)).toBe('Show 50 more')
    expect(btn(meta({ total: 98 }), 75)).toBe('Show 23 more')
    expect(btn(meta({ total: 76 }), 75)).toBe('Show 1 more')
    expect(btn(meta({ matched: 60, restUsd: null }), 25, 'ann')).toBe('Show 35 more')
  })
})
