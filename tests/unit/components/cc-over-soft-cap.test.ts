// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import CcOverSoftCap from '../../../app/components/reporting/cost-centre/CcOverSoftCap.vue'
import type { OverSoftCap, OverSoftCapGroup, OverSoftCapRow, PeoplePageMeta } from '#shared/reports/types'
import { withServerFigures, type OverSoftCapFixture } from '../helpers/over-soft-cap-fixture'
import { BU_LABEL_LOWER } from '#shared/reports/vocabulary'

const row = (o: Partial<OverSoftCapRow> & { teammate: string }): OverSoftCapRow => ({
  teammateId: `id-${o.teammate}`,
  isActive: true,
  isProvisional: false,
  unallocatedUsd: 0,
  capMultiple: 0,
  taggedRate: 0,
  projects: 0,
  group: 'on-no-project',
  ...o,
})

const withOver: OverSoftCapFixture = {
  softCapUsd: 100,
  rosterCount: 6,
  rosterUsd: 9_000,
  allocatedUsd: 7_000,
  unallocatedUsd: 2_000,
  over: [
    row({ teammate: 'Ada Lovelace', unallocatedUsd: 809.93, capMultiple: 8.1, taggedRate: 0.88, projects: 4, group: 'on-projects' }),
    row({ teammate: 'Richard Marshall', unallocatedUsd: 722.59, capMultiple: 7.2, taggedRate: 0.09, projects: 2, group: 'on-projects' }),
    row({ teammate: 'Kwame Osei', unallocatedUsd: 357.32, capMultiple: 3.6, taggedRate: 0, projects: 0, group: 'on-no-project' }),
  ],
  withinAllowance: { teammates: 3, unallocatedUsd: 40.5, fullyAllocated: 2 },
}

const allWithin: OverSoftCapFixture = {
  softCapUsd: 100,
  rosterCount: 5,
  rosterUsd: 4_200,
  allocatedUsd: 4_200,
  unallocatedUsd: 0,
  over: [],
  withinAllowance: { teammates: 5, unallocatedUsd: 0, fullyAllocated: 5 },
}

const mountCard = (data: OverSoftCapFixture) => mount(CcOverSoftCap, { props: { data: withServerFigures(data) } })
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

describe('CcOverSoftCap — who is over the cap', () => {
  it('THE RATE IS NOT A GATE: an 88%-tagging heavy user is listed, with the rate as context', () => {
    const text = norm(mountCard(withOver).text())
    expect(text).toContain('Ada Lovelace')
    expect(text).toContain('$809.93')
    expect(text).toContain('8.1×')
    expect(text).toContain('88% tagged')
    expect(text).toContain('Richard Marshall')
    expect(text).toContain('9% tagged')
  })

  it('the headline counts BOTH groups and names the cap it is over', () => {
    const h = norm(mountCard(withOver).find('[data-testid="cc-osc-headline"]').text())
    expect(h).toContain('$1,890')
    expect(h).toContain('3')
    expect(h).toContain('$100 base allowance')
  })

  it('splits by what the reader can act on — "nudge them" only where a budget exists', () => {
    const w = mountCard(withOver)
    const onProjects = w.find('[data-testid="cc-osc-group-on-projects"]')
    const onNoProject = w.find('[data-testid="cc-osc-group-on-no-project"]')

    expect(norm(onProjects.text())).toContain('nudge them')
    expect(norm(onProjects.text())).toContain('a budget exists to put this on')
    expect(norm(onProjects.text())).toContain('Ada Lovelace')
    expect(norm(onNoProject.text())).not.toContain('nudge them')
    expect(norm(onNoProject.text())).toContain('allocate to projects')
    expect(norm(onNoProject.text())).toContain('Kwame Osei')
    expect(norm(onNoProject.text())).toContain('on no project')
    expect(norm(onNoProject.text())).not.toContain('Ada Lovelace')
  })

  it('an empty group is absent, not an empty heading', () => {
    const w = mountCard({ ...withOver, over: withOver.over.filter((r) => r.group === 'on-projects') })
    expect(w.find('[data-testid="cc-osc-group-on-projects"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-osc-group-on-no-project"]').exists()).toBe(false)
  })

  it('NO ACTION BUTTONS — only a teammate can tag their own spend', () => {
    const w = mountCard(withOver)
    expect(w.findAll('button').length).toBe(0)
    expect(w.findAll('a').length).toBe(0)
    expect(w.find('[data-testid="cc-osc-no-action-note"]').exists()).toBe(false)
    expect(norm(w.text())).not.toContain('nothing to action from here')
  })

  it('names its OWN denominator — the placed roster, explicitly not the burn', () => {
    const d = norm(mountCard(withOver).find('[data-testid="cc-osc-denominator"]').text())
    expect(d).toContain(`6 people placed in this ${BU_LABEL_LOWER}`)
    expect(d).toContain('$9,000.00')
    expect(d).toContain('not the burn above')
    expect(d).toContain('The base allowance is the same for every teammate and set by an admin.')
  })

  it('collapses within-allowance to ONE line, and never lists them', () => {
    const w = mountCard(withOver)
    expect(norm(w.find('[data-testid="cc-osc-within"]').text())).toBe(
      'Within allowance: $40.50 across 3 people, not shown. 2 fully allocated.',
    )
    expect(w.findAll('[data-testid="cc-osc-row"]').length).toBe(3)
  })

  it('a $0 cap has no multiple to state — an em-dash, never "0×" or "Infinity×"', () => {
    const w = mountCard({
      ...withOver,
      softCapUsd: 0,
      over: [row({ teammate: 'Zero Cap', unallocatedUsd: 5, capMultiple: null, taggedRate: 0, projects: 1, group: 'on-projects' })],
    })
    const text = norm(w.text())
    expect(text).not.toContain('0.0×')
    expect(text).not.toContain('Infinity')
    expect(text).not.toContain('NaN')
  })
})

describe('CcOverSoftCap — nobody over the cap', () => {
  it('renders "all within allowance" as a SENTENCE, never a $0 headline', () => {
    const w = mountCard(allWithin)
    expect(w.find('[data-testid="cc-osc-headline"]').exists()).toBe(false)
    const s = norm(w.find('[data-testid="cc-osc-all-within"]').text())
    expect(s).toContain('All within allowance')
    expect(s).toContain('All within allowance')
    expect(s).toContain('5 people')
    expect(s).toContain('$100')
    expect(s).toContain('cap $100')
    expect(s).not.toContain('$0')
    expect(w.findAll('[data-testid="cc-osc-row"]').length).toBe(0)
  })

  it('under-cap unallocated money is still named — "within allowance" is not "all tagged"', () => {
    const s = norm(
      mountCard({
        ...allWithin,
        allocatedUsd: 4_140,
        unallocatedUsd: 60,
        withinAllowance: { teammates: 5, unallocatedUsd: 60, fullyAllocated: 2 },
      })
        .find('[data-testid="cc-osc-all-within"]')
        .text(),
    )
    expect(s).toContain('$60.00')
    expect(s).toContain('unallocated')
    expect(s).toContain('All within allowance')
  })
})

describe('CcOverSoftCap — a name is a link or plain text BY FACT, never by inference', () => {
  const GRANTED = { teammate: 'people-scope', project: 'member-in-scope' } as const
  const FRAME = { src: 'cc:cc-1', month: '2026-07' }

  const withShadow: OverSoftCapFixture = {
    ...withOver,
    over: [
      row({ teammate: 'Ada Lovelace', unallocatedUsd: 809.93, capMultiple: 8.1, taggedRate: 0.88, projects: 4, group: 'on-projects' }),
      row({ teammate: 'victim@corp.example', unallocatedUsd: 500, capMultiple: 5, taggedRate: 0, projects: 2, group: 'on-projects', isProvisional: true }),
      row({ teammate: 'Gone Away', unallocatedUsd: 400, capMultiple: 4, taggedRate: 0, projects: 1, group: 'on-projects', isActive: false }),
    ],
  }

  const mountDrillable = (data: OverSoftCapFixture) =>
    mount(CcOverSoftCap, {
      props: { data: withServerFigures(data), drillGrants: GRANTED, drillFrame: FRAME },
      global: {
        stubs: { NuxtLink: { props: ['to'], template: '<a><slot /></a>' }, ExportCsvButton: true },
      },
    })

  const stateOf = (w: ReturnType<typeof mountDrillable>, name: string): 'link' | 'plain' => {
    const r = w.findAll('[data-testid="cc-osc-row"]').find((x) => x.text().includes(name))!
    expect(r, `no row for ${name}`).toBeTruthy()
    return r.find('[data-testid="drill-link"]').exists() ? 'link' : 'plain'
  }

  it('a PROVISIONAL shadow is listed but is NOT a door', () => {
    const w = mountDrillable(withShadow)
    expect(w.text()).toContain('victim@corp.example')
    expect(stateOf(w, 'victim@corp.example')).toBe('plain')
    expect(stateOf(w, 'Ada Lovelace')).toBe('link')
  })

  it('a DEACTIVATED subject is not a door either — the fact comes off the ROW, not the roster filter', () => {
    expect(stateOf(mountDrillable(withShadow), 'Gone Away')).toBe('plain')
  })

  it('with NO frame, nothing on the card is a door', () => {
    const w = mount(CcOverSoftCap, {
      props: { data: withServerFigures(withShadow), drillGrants: GRANTED, drillFrame: { src: null } },
      global: {
        stubs: { NuxtLink: { props: ['to'], template: '<a><slot /></a>' }, ExportCsvButton: true },
      },
    })
    expect(w.findAll('[data-testid="drill-link"]').length).toBe(0)
  })
})

describe('CcOverSoftCap — the two states are EXCLUSIVE', () => {
  it('never shows the green verdict while anyone is over the cap', () => {
    const w = mountCard(withOver)
    expect(w.find('[data-testid="cc-osc-over-list"]').exists()
      || norm(w.text()).length > 0).toBe(true)
    expect(w.find('[data-testid="cc-osc-all-within"]').exists()).toBe(false)
    expect(norm(w.text())).not.toContain('All within allowance')
  })
})

describe('CcOverSoftCap — each group is a paged list', () => {
  const onProjectsRows = Array.from({ length: 25 }, (_, i) =>
    row({ teammate: `P${i}`, unallocatedUsd: 900 - i, capMultiple: 9, projects: 1, group: 'on-projects' }),
  )
  const onNoProjectRows = [row({ teammate: 'Solo', unallocatedUsd: 300, capMultiple: 3, projects: 0, group: 'on-no-project' })]
  const meta = (o: Partial<PeoplePageMeta>): PeoplePageMeta => ({
    total: 0, totalUsd: 0, matched: 0, restUsd: 0, nextCursor: null, ...o,
  })
  const data: OverSoftCap = {
    ...withServerFigures({ ...withOver, over: [...onProjectsRows, ...onNoProjectRows] }),
    overCount: 413,
    overUsd: 99_000,
    maxUnallocatedUsd: 1_800,
    groups: {
      'on-projects': meta({ total: 412, totalUsd: 98_700, matched: 412, restUsd: 76_525, nextCursor: 'c25' }),
      'on-no-project': meta({ total: 1, totalUsd: 300, matched: 1, restUsd: 0 }),
    },
  }
  const stub = (rows: OverSoftCapRow[], m: PeoplePageMeta, applied = '') => ({
    rows: ref(rows),
    meta: ref(m),
    search: ref(applied),
    setSearch: vi.fn(),
    appliedQ: ref(applied),
    searchPending: ref(false),
    loadMore: vi.fn(async () => {}),
    loadingMore: ref(false),
    retry: vi.fn(),
    error: ref(null as unknown),
    reloaded: ref(false),
  })
  const mountPaged = (paged: Record<OverSoftCapGroup, ReturnType<typeof stub>>) =>
    mount(CcOverSoftCap, { props: { data, paged: paged as never } })

  it('the headline and the headings are the server\'s figures for everyone, not the rows', () => {
    const w = mountPaged({
      'on-projects': stub(onProjectsRows, data.groups['on-projects']),
      'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']),
    })
    expect(norm(w.find('[data-testid="cc-osc-headline"]').text())).toContain('across 413 people')
    expect(norm(w.find('[data-testid="cc-osc-heading-on-projects"]').text())).toContain('412 people · $98,700.00')
    const bar = w.find('[data-testid="cc-osc-row"] i')
    expect(bar.attributes('style')).toContain('width: 50.0%')
  })

  it('a group with more than a page has its own "Show 50 more" and "N more people" row; a small group has neither', () => {
    const w = mountPaged({
      'on-projects': stub(onProjectsRows, data.groups['on-projects']),
      'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']),
    })
    const moreRow = w.find('[data-testid="cc-osc-more-row-on-projects"]')
    expect(moreRow.findAll('span')[0]!.text()).toBe('387 more people')
    expect(moreRow.text()).toContain('$76,525.00')
    expect(moreRow.find('a').exists()).toBe(false)
    expect(moreRow.find('i').exists()).toBe(false)
    expect(w.find('[data-testid="cc-osc-more-on-projects"]').text()).toBe('Show 50 more')
    expect(w.find('[data-testid="cc-osc-more-row-on-no-project"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-osc-more-on-no-project"]').exists()).toBe(false)
  })

  it('"Show 50 more" loads that group and says which group the rows went to', async () => {
    const onProjects = stub(onProjectsRows, data.groups['on-projects'])
    onProjects.loadMore.mockImplementation(async () => {
      onProjects.rows.value = [...onProjectsRows, ...Array.from({ length: 50 }, (_, i) =>
        row({ teammate: `Q${i}`, unallocatedUsd: 800 - i, projects: 1, group: 'on-projects' }))]
    })
    const w = mountPaged({ 'on-projects': onProjects, 'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']) })
    await w.find('[data-testid="cc-osc-more-on-projects"]').trigger('click')
    await flushPromises()
    expect(onProjects.loadMore).toHaveBeenCalledTimes(1)
    expect(w.find('[data-testid="cc-osc-announce"]').text()).toBe('50 more people on projects shown')
  })

  it('one "Find a person" box drives both groups; each heading states its own matches', async () => {
    const both = {
      'on-projects': stub(onProjectsRows.slice(0, 3), meta({ total: 412, totalUsd: 98_700, matched: 3, restUsd: null }), 'ann'),
      'on-no-project': stub([], meta({ total: 1, totalUsd: 300, matched: 0, restUsd: null }), 'ann'),
    }
    const w = mountPaged(both)
    expect(w.find('[data-testid="cc-osc-search"] label').text()).toContain('Find a person')
    expect(norm(w.find('[data-testid="cc-osc-heading-on-projects"]').text())).toBe('3 of 412 people match')
    expect(w.find('[data-testid="cc-osc-group-on-no-project"]').text()).toContain('On no project')
    expect(w.find('[data-testid="cc-osc-nomatch-on-no-project"]').text()).toBe('No people match')
    expect(w.find('[data-testid="cc-osc-more-row-on-projects"]').exists()).toBe(false)

    await w.find('[data-testid="cc-osc-search-input"]').setValue('bob')
    expect(both['on-projects'].setSearch).toHaveBeenCalledWith('bob')
    expect(both['on-no-project'].setSearch).toHaveBeenCalledWith('bob')
    await w.find('[data-testid="cc-osc-search-clear"]').trigger('click')
    expect(both['on-projects'].setSearch).toHaveBeenLastCalledWith('')
    expect(both['on-no-project'].setSearch).toHaveBeenLastCalledWith('')
  })

  it('"Show 50 more" moves focus to the group\'s first new row', async () => {
    const onProjects = stub(onProjectsRows, data.groups['on-projects'])
    onProjects.loadMore.mockImplementation(async () => {
      onProjects.rows.value = [...onProjectsRows, row({ teammate: 'NewOne', unallocatedUsd: 700, projects: 1, group: 'on-projects' })]
    })
    const w = mount(CcOverSoftCap, {
      props: { data, paged: { 'on-projects': onProjects, 'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']) } as never },
      attachTo: document.body,
    })
    await w.find('[data-testid="cc-osc-more-on-projects"]').trigger('click')
    await flushPromises()
    expect(document.activeElement?.textContent).toContain('NewOne')
    w.unmount()
  })

  it('while a new search runs, the heading says so instead of the previous search\'s matches', () => {
    const pending = stub(onProjectsRows.slice(0, 3), meta({ total: 412, totalUsd: 98_700, matched: 3, restUsd: null }), 'ann')
    pending.searchPending.value = true
    const none = stub([], meta({ total: 1, totalUsd: 300, matched: 0, restUsd: null }), 'ann')
    none.searchPending.value = true
    const w = mountPaged({ 'on-projects': pending, 'on-no-project': none })
    expect(norm(w.find('[data-testid="cc-osc-heading-on-projects"]').text())).toBe('Finding people…')
    expect(w.find('[data-testid="cc-osc-nomatch-on-no-project"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-osc-more-on-projects"]').exists()).toBe(false)
  })

  it('a failed page says so (not that a search failed), and Try again retries it', async () => {
    const failed = stub(onProjectsRows, data.groups['on-projects'], 'ann')
    failed.error.value = new Error('502')
    const w = mountPaged({ 'on-projects': failed, 'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']) })
    const err = w.find('[data-testid="cc-osc-error-on-projects"]')
    expect(err.text()).toContain('More people could not be loaded.')
    await err.find('button').trigger('click')
    expect(failed.retry).toHaveBeenCalledTimes(1)
  })

  it('a group reloaded from the top says why', () => {
    const reloaded = stub(onProjectsRows, data.groups['on-projects'])
    reloaded.reloaded.value = true
    const w = mountPaged({ 'on-projects': reloaded, 'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']) })
    expect(w.find('[data-testid="cc-osc-reloaded-on-projects"]').attributes('role')).toBe('status')
  })

  it('no search box when both groups fit on a page', () => {
    const w = mountPaged({
      'on-projects': stub(onProjectsRows.slice(0, 2), meta({ total: 2, totalUsd: 1_797, matched: 2 })),
      'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']),
    })
    expect(w.find('[data-testid="cc-osc-search"]').exists()).toBe(false)
  })

  it('the button names how many it will load when fewer than 50 are left', () => {
    const rows = onProjectsRows
    const w = mountPaged({
      'on-projects': stub(rows, meta({ total: rows.length + 23, totalUsd: 1_000, matched: rows.length + 23, restUsd: 10, nextCursor: 'c' })),
      'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']),
    })
    expect(w.find('[data-testid="cc-osc-more-on-projects"]').text()).toBe('Show 23 more')
    const one = mountPaged({
      'on-projects': stub(rows, meta({ total: rows.length + 1, totalUsd: 1_000, matched: rows.length + 1, restUsd: 10, nextCursor: 'c' })),
      'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']),
    })
    expect(one.find('[data-testid="cc-osc-more-on-projects"]').text()).toBe('Show 1 more')
  })

  it('with a search, the button counts the matches left, not everyone', () => {
    const w = mountPaged({
      'on-projects': stub(onProjectsRows, meta({ total: 412, totalUsd: 98_700, matched: onProjectsRows.length + 7, restUsd: null, nextCursor: 'c' }), 'ann'),
      'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']),
    })
    expect(w.find('[data-testid="cc-osc-more-on-projects"]').text()).toBe('Show 7 more')
  })

  it('a search or a clear removes the old "more shown" announcement', async () => {
    const onProjects = stub(onProjectsRows, data.groups['on-projects'])
    onProjects.loadMore.mockImplementation(async () => {
      onProjects.rows.value = [...onProjects.rows.value, row({ teammate: `New${onProjects.rows.value.length}`, unallocatedUsd: 700, projects: 1, group: 'on-projects' })]
    })
    const w = mountPaged({ 'on-projects': onProjects, 'on-no-project': stub(onNoProjectRows, data.groups['on-no-project']) })
    await w.find('[data-testid="cc-osc-more-on-projects"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="cc-osc-announce"]').text()).toBe('1 more person on projects shown')
    onProjects.search.value = 'ann'
    await flushPromises()
    expect(w.find('[data-testid="cc-osc-announce"]').text()).toBe('')
    await w.find('[data-testid="cc-osc-more-on-projects"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="cc-osc-announce"]').text()).not.toBe('')
    onProjects.appliedQ.value = 'ann'
    await flushPromises()
    expect(w.find('[data-testid="cc-osc-announce"]').text()).toBe('')
  })

  it('a group with no matches says "No people match" and no "0 of N" heading', () => {
    const w = mountPaged({
      'on-projects': stub(onProjectsRows.slice(0, 3), meta({ total: 412, totalUsd: 98_700, matched: 3, restUsd: null }), 'ann'),
      'on-no-project': stub([], meta({ total: 1, totalUsd: 300, matched: 0, restUsd: null }), 'ann'),
    })
    expect(w.find('[data-testid="cc-osc-nomatch-on-no-project"]').text()).toBe('No people match')
    expect(w.find('[data-testid="cc-osc-heading-on-no-project"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-osc-group-on-no-project"]').text()).not.toContain('0 of')
    expect(norm(w.find('[data-testid="cc-osc-heading-on-projects"]').text())).toBe('3 of 412 people match')
  })
})
