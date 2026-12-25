// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ProjectWorkItems from '../../../app/components/projects/ProjectWorkItems.vue'
import type { WorkItemDetail, WorkItemsReport, WorkItemRow } from '../../../shared/work/report'

const item = (over: Partial<WorkItemRow>): WorkItemRow => ({
  work_item: 'app#1566',
  cost_usd: '88.00',
  rework_usd: '21.00',
  rework_share: 0.24,
  rework_warn: true,
  delivered: true,
  inferred_usd: '0.00',
  by_activity: [
    { activity: 'Development', cost_usd: '60.00' },
    { activity: 'Rework', cost_usd: '28.00' },
  ],
  ...over,
})

const report = (over: Partial<WorkItemsReport> = {}): WorkItemsReport => ({
  has_work_items: true,
  window: { from: '2026-12-01', to: '2026-12-31' },
  project_total_usd: '300.00',
  work_item_total_usd: '135.00',
  not_tied_usd: '165.00',
  tiles: {
    delivered_items: 2,
    median_cost_per_delivered_usd: '67.50',
    rework_share: 0.22,
    rework_warn: true,
    started_items: 3,
    started_delivered: 2,
    completion_rate: 2 / 3,
    started_not_delivered_usd: '12.00',
    claude_usd: '108.00',
    copilot_usd: '27.00',
    openai_usd: '0.00',
    other_usd: '0.00',
  },
  activities: ['Development', 'Rework', 'Release'],
  items: [
    item({}),
    item({ work_item: 'app#1571', cost_usd: '47.00', rework_usd: '3.00', rework_share: 0.06, rework_warn: false, delivered: false, by_activity: [{ activity: 'Development', cost_usd: '47.00' }] }),
  ],
  items_total: 2,
  items_hidden: 0,
  hidden_usd: '0.00',
  inferred_share: 0.25,
  use_cases: [
    {
      activity: 'Development',
      use_case: 'dependency update',
      cost_usd: '40.00',
      work_items: 2,
      tiers: [
        { tier: 'frontier', cost_usd: '36.00' },
        { tier: 'workhorse', cost_usd: '4.00' },
      ],
      frontier_share: 0.9,
      mostly_frontier: true,
    },
    {
      activity: 'Development',
      use_case: 'unspecified',
      cost_usd: '60.00',
      work_items: 1,
      tiers: [{ tier: 'workhorse', cost_usd: '60.00' }],
      frontier_share: 0,
      mostly_frontier: false,
    },
  ],
  ...over,
})

const detail: WorkItemDetail = {
  work_item: 'app#1566',
  window: { from: '2026-12-01', to: '2026-12-31' },
  cost_usd: '88.00',
  delivered: true,
  inferred_usd: '0.00',
  by_use_case: [{ activity: 'Development', use_case: 'new feature', cost_usd: '60.00' }],
  by_harness: [{ harness: 'Claude Code', cost_usd: '88.00' }],
  by_model: [{ model: 'claude-opus-4-7', tier: 'frontier', cost_usd: '88.00' }],
  weeks: [
    { week: '2026-11-30', cost_usd: '70.00', partial: false },
    { week: '2026-12-07', cost_usd: '18.00', partial: true },
  ],
  settled_through: '2026-12-09',
}

const query = { month: '2026-12' }
const mountIt = (r: WorkItemsReport | { has_work_items: false } | null | undefined, extra: Record<string, unknown> = {}) =>
  mount(ProjectWorkItems, { props: { report: r, base: '/api/v1/me/projects/APP-1', windowQuery: query, ...extra } })

async function mountOpen(...args: Parameters<typeof mountIt>) {
  const w = mountIt(...args)
  await w.get('[data-testid="work-items-toggle"]').trigger('click')
  return w
}

let calls: { url: string; query: Record<string, unknown> }[]
beforeEach(() => {
  calls = []
  vi.stubGlobal('$fetch', async (url: string, opts: { query: Record<string, unknown> }) => {
    calls.push({ url, query: opts.query })
    return detail
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('ProjectWorkItems', () => {
  it('renders nothing without work items', () => {
    for (const r of [null, undefined, { has_work_items: false as const }]) {
      const w = mountIt(r)
      expect(w.find('[data-testid="project-work-items"]').exists()).toBe(false)
    }
  })

  it.each([
    ['0.00', '2 delivered, half cost under $0.01', 'under $0.01'],
    [null, '2 delivered', 'n/a'],
  ])('with a middle cost of %s it reads "%s"', async (median, words, tile) => {
    const r = report()
    const w = mountIt({ ...r, tiles: { ...r.tiles, median_cost_per_delivered_usd: median } })
    expect(w.get('[data-testid="work-items-line"]').text()).toBe(words)
    await w.get('[data-testid="work-items-toggle"]').trigger('click')
    expect(w.get('[data-testid="wi-tile-median"]').text()).toContain(tile)
  })

  it('is one closed line until the reader opens it', async () => {
    const w = mountIt(report())
    const toggle = w.get('[data-testid="work-items-toggle"]')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(w.get('[data-testid="work-items-line"]').text()).toBe('2 delivered, half cost about $67.50 or less')
    for (const id of ['work-items-tiles', 'work-items-list', 'work-items-view-use-cases', 'work-items-footnote']) {
      expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(false)
    }
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(w.find('[data-testid="work-items-list"]').exists()).toBe(true)
    await toggle.trigger('click')
    expect(w.find('[data-testid="work-items-list"]').exists()).toBe(false)
  })

  it('the closed line states no median it does not have, and says when no work item is named', () => {
    const lineOf = (over: Partial<WorkItemsReport>) => mountIt(report(over)).get('[data-testid="work-items-line"]').text()
    expect(lineOf({ tiles: { ...report().tiles, delivered_items: 0, median_cost_per_delivered_usd: null } })).toBe('0 delivered')
    expect(lineOf({ classified_only: true, items: [], items_total: 0 })).toBe('no work items named')
  })

  it('shows one "Not tied to a work item" row, split by activity, when only classified activity exists', async () => {
    const w = await mountOpen(
      report({
        classified_only: true,
        project_total_usd: '120.00',
        work_item_total_usd: '0.00',
        not_tied_usd: '120.00',
        items: [],
        items_total: 0,
        use_cases: [],
        inferred_share: null,
        activities: ['Development', 'Testing'],
        not_tied_by_activity: [
          { activity: 'Development', cost_usd: '80.00' },
          { activity: 'Testing', cost_usd: '40.00' },
        ],
      }),
    )
    expect(w.find('[data-testid="work-items-classified-only-note"]').exists()).toBe(true)
    const rows = w.findAll('[data-testid="work-items-list"] > li')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.attributes('data-testid')).toBe('work-item-not-tied')
    expect(rows[0]!.text()).toContain('$120.00')
    expect(rows[0]!.findAll('[data-legend]').map((l) => l.text()).join(' ')).toContain('Testing')
    expect(w.find('[data-testid="work-items-tiles"]').exists()).toBe(false)
    expect(w.find('[data-testid="work-items-view-use-cases"]').exists()).toBe(false)
    expect(w.find('[data-testid="work-items-footnote"]').exists()).toBe(false)
  })

  it('draws the tiles, one row per item, and the not tied row last', async () => {
    const w = await mountOpen(report())
    expect(w.get('h2').text()).toContain('Cost per work item')
    expect(w.get('[data-testid="wi-tile-delivered"]').text()).toContain('2')
    expect(w.get('[data-testid="wi-tile-median"]').text()).toContain('$67.50')
    expect(w.get('[data-testid="wi-tile-rework"]').text()).toContain('22%')
    expect(w.get('[data-testid="wi-tile-completion"]').text()).toContain('67%')
    expect(w.get('[data-testid="wi-tile-completion"]').text()).toContain('$12.00 went on the ones that were not')
    expect(w.get('[data-testid="wi-tile-split"]').text()).toContain('80% / 20%')
    const rows = w.findAll('[data-testid^="work-item-row-"]').map((r) => r.attributes('data-testid'))
    expect(rows).toEqual(['work-item-row-app#1566', 'work-item-row-app#1571'])
    const last = w.get('[data-testid="work-items-list"]').element.lastElementChild!
    expect(last.getAttribute('data-testid')).toBe('work-item-not-tied')
    expect(last.textContent).toContain('$165.00')
    expect(w.get('[data-testid="work-item-delivered-app#1566"]').text()).toBe('Delivered')
    expect(w.get('[data-testid="work-item-delivered-app#1571"]').text()).toBe('Not delivered')
  })

  it('uses the warning colour for rework above the line only', async () => {
    const w = await mountOpen(report())
    expect(w.get('[data-testid="work-item-rework-app#1566"]').attributes('data-warn')).toBe('true')
    expect(w.get('[data-testid="work-item-rework-app#1566"]').classes()).toContain('text-rag-amber')
    expect(w.get('[data-testid="work-item-rework-app#1571"]').attributes('data-warn')).toBe('false')
    expect(w.get('[data-testid="work-item-rework-app#1571"]').classes()).not.toContain('text-rag-amber')
    expect(w.get('[data-testid="wi-tile-rework"]').text()).toContain('Above 20%')
  })

  it('colours activities in the order the page uses', async () => {
    const w = await mountOpen(report())
    const bar = w.get('[data-testid="work-item-row-app#1566"] [data-testid="broken-down-bar"]')
    expect(bar.get('[data-segment="Development"]').attributes('style')).toContain('var(--brand-harmony)')
    expect(bar.get('[data-segment="Rework"]').attributes('style')).toContain('var(--brand-vision)')
  })

  it('says how many items are left out of the list', async () => {
    const w = await mountOpen(report({ items_hidden: 4, hidden_usd: '9.50', items_total: 6 }))
    expect(w.get('[data-testid="work-items-hidden"]').text()).toContain('and 4 more work items, $9.50 in total')
  })

  it('leaves out the not tied row when nothing is untied', async () => {
    expect((await mountOpen(report({ not_tied_usd: '0.00' }))).find('[data-testid="work-item-not-tied"]').exists()).toBe(false)
  })

  it('opens a row, reads the item for the same window, and closes it again', async () => {
    const w = await mountOpen(report())
    const open = w.get('[data-testid="work-item-open-app#1566"]')
    expect(open.attributes('aria-expanded')).toBe('false')
    await open.trigger('click')
    await flushPromises()
    expect(open.attributes('aria-expanded')).toBe('true')
    expect(calls).toEqual([{ url: '/api/v1/me/projects/APP-1/work-items/item', query: { month: '2026-12', item: 'app#1566' } }])
    const panel = w.get('[data-testid="work-item-detail"]')
    expect(panel.get('[data-testid="work-item-by-use-case"]').text()).toContain('Development, new feature')
    expect(panel.get('[data-testid="work-item-by-harness"]').text()).toContain('Claude Code')
    expect(panel.get('[data-testid="work-item-by-model"]').text()).toContain('claude-opus-4-7')
    expect(panel.get('[data-testid="work-item-by-model"]').text()).toContain('Frontier')
    const weeks = panel.findAll('[data-week]')
    expect(weeks.map((x) => x.attributes('data-partial'))).toEqual(['false', 'true'])
    expect(panel.get('[data-testid="work-item-trend-partial"]').text()).toContain('still filling')
    await open.trigger('click')
    expect(w.find('[data-testid="work-item-detail"]').exists()).toBe(false)
  })

  it('shows a retry when the item cannot be read', async () => {
    vi.stubGlobal('$fetch', async () => {
      throw new Error('boom')
    })
    const w = await mountOpen(report())
    await w.get('[data-testid="work-item-open-app#1566"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="work-item-detail"]').text()).toContain('This work item could not be read')
    expect(w.find('[data-testid="work-item-detail-retry"]').exists()).toBe(true)
  })

  it('reads an open item again when the window changes, from the base it is given', async () => {
    const w = await mountOpen(report(), { base: '/api/v1/reports/project/APP-1' })
    await w.get('[data-testid="work-item-open-app#1566"]').trigger('click')
    await flushPromises()
    await w.setProps({ windowQuery: { month: '2026-11' } })
    await flushPromises()
    expect(calls).toEqual([
      { url: '/api/v1/reports/project/APP-1/work-items/item', query: { month: '2026-12', item: 'app#1566' } },
      { url: '/api/v1/reports/project/APP-1/work-items/item', query: { month: '2026-11', item: 'app#1566' } },
    ])
  })

  it('a slow answer for the previous window never shows under the new one', async () => {
    const pending: Array<(v: WorkItemDetail) => void> = []
    vi.stubGlobal('$fetch', (_url: string, opts: { query: Record<string, unknown> }) => {
      calls.push({ url: _url, query: opts.query })
      return new Promise<WorkItemDetail>((resolve) => pending.push(resolve))
    })
    const w = await mountOpen(report())
    await w.get('[data-testid="work-item-open-app#1566"]').trigger('click')
    await w.setProps({ windowQuery: { month: '2026-11' } })
    await flushPromises()
    expect(pending).toHaveLength(2)
    pending[1]!({ ...detail, cost_usd: '11.00', by_harness: [{ harness: 'November harness', cost_usd: '11.00' }] })
    await flushPromises()
    pending[0]!({ ...detail, by_harness: [{ harness: 'December harness', cost_usd: '88.00' }] })
    await flushPromises()
    const harness = w.get('[data-testid="work-item-by-harness"]').text()
    expect(harness).toContain('November harness')
    expect(harness).not.toContain('December harness')
  })

  it('says the section could not be read, with a retry, instead of leaving it out', async () => {
    const w = mountIt(null, { failed: true })
    expect(w.get('[data-testid="project-work-items-error"]').text()).toContain('The work items could not be read')
    await w.get('[data-testid="project-work-items-retry"]').trigger('click')
    expect(w.emitted('retry')).toHaveLength(1)
    expect(mountIt(null).find('[data-testid="project-work-items-error"]').exists()).toBe(false)
  })

  it('toggles to the use case view with the frontier share marked', async () => {
    const w = await mountOpen(report())
    expect(w.find('[data-testid="work-items-use-cases"]').exists()).toBe(false)
    await w.get('[data-testid="work-items-view-use-cases"]').trigger('click')
    expect(w.get('[data-testid="work-items-view-use-cases"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="work-items-list"]').exists()).toBe(false)
    const dep = w.get('[data-testid="use-case-row-Development-dependency update"]')
    expect(dep.text()).toContain('$40.00')
    expect(dep.text()).toContain('90%')
    expect(dep.find('[data-warn="true"]').exists()).toBe(true)
    expect(dep.find('[data-segment="frontier"]').exists()).toBe(true)
    const plain = w.get('[data-testid="use-case-row-Development-unspecified"]')
    expect(plain.find('[data-warn="true"]').exists()).toBe(false)
    await w.get('[data-testid="work-items-view-items"]').trigger('click')
    expect(w.find('[data-testid="work-items-list"]').exists()).toBe(true)
  })

  it('discloses the inferred share, and says none when there is none', async () => {
    expect((await mountOpen(report())).get('[data-testid="work-items-footnote"]').text()).toContain('25% of this spend is inferred')
    const none = (await mountOpen(report({ inferred_share: 0 }))).get('[data-testid="work-items-footnote"]').text()
    expect(none).toContain('None of it is inferred')
  })

  it('writes no em dash', async () => {
    expect((await mountOpen(report())).text()).not.toContain('—')
  })
})

describe('a work item with usage that has no price', () => {
  it('reads "at least" or "Unknown", with no share bar and no amount stated as whole', async () => {
    const r = report()
    const w = await mountOpen({
      ...r,
      unpriced: true,
      tiles: { ...r.tiles, unpriced: true, started_unpriced: true, rework_share: null, rework_warn: false },
      items: [item({ cost_usd: '88.00', unpriced: true, rework_share: null, rework_warn: false }), item({ work_item: 'app#1571', cost_usd: '0.00', unpriced: true, rework_share: null, rework_warn: false })],
      inferred_share: null,
    })
    expect(w.get('[data-testid="work-item-row-app#1566"]').text()).toContain('at least $88.00')
    expect(w.get('[data-testid="work-item-row-app#1571"]').text()).toContain('Unknown')
    expect(w.get('[data-testid="wi-tile-completion"]').text()).toContain('at least $12.00 went')
    expect(w.get('[data-testid="wi-tile-split"]').text()).toContain('n/a')
    expect(w.get('[data-testid="work-item-not-tied"]').text()).toContain('at least $165.00')
    expect(w.get('[data-testid="work-items-footnote"]').text()).toContain('no share is given')
    expect(w.get('[data-testid="work-items-footnote"]').text()).not.toContain('None of it is inferred')
  })
})
