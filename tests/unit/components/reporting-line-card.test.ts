// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import { useReportingLineStamp } from '../../../app/composables/useReportingLineStamp'
import Card from '../../../app/components/reporting/ReportingLineCard.vue'

const base = {
  rows: [
    { key: '__not-tied', label: 'Not tied to a person', usd: 0 },
    { key: '__not_in_directory', label: 'Not in today’s directory', usd: 0 },
  ],
  headlineUsd: 0,
  people: { restUsd: 0, nextCursor: null },
  trail: [],
  directory: { read: true, builtAt: '2026-07-01T00:00:00Z' },
  jobFunctionFieldLabel: 'Job title',
  measure: 'billed',
}

let asked: { query: Record<string, string> } | null = null

function mountCard(data: unknown, role = 'platform-admin') {
  vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
  vi.stubGlobal('useLazyFetch', (_url: unknown, opts: { query: { value: Record<string, string> } }) => {
    asked = { query: opts.query.value }
    return { data: ref(data), error: ref(null), refresh: vi.fn(), status: ref('success') }
  })
  return mount(Card, {
    props: { endpoint: '/api/v1/reports/region/reporting-lines', params: { month: '2026-07' } },
    global: { stubs: { NuxtLink: { props: ['to'], template: '<a :href="to" v-bind="$attrs"><slot /></a>' } } },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  asked = null
  useReportingLineStamp().value = null
})

describe('ReportingLineCard billed window', () => {
  it('a window with no derived bill says "no data yet" and draws no zero-valued rows', () => {
    const w = mountCard({ ...base, billedLane: { availability: 'no-data-yet', arms: [] } })
    expect(w.find('[data-testid="reporting-line-no-data-yet"]').text()).toContain('No billed data for this period yet')
    expect(w.text()).not.toContain('Not tied to a person')
    expect(w.text()).not.toContain('Not in today’s directory')
  })

  it('a derived bill still draws the groups', () => {
    const w = mountCard({ ...base, billedLane: { availability: 'present', arms: [] } })
    expect(w.find('[data-testid="reporting-line-no-data-yet"]').exists()).toBe(false)
    expect(w.text()).toContain('Not in today’s directory')
  })

  it('words the placement check clocks exactly as the Placement page does', () => {
    const check = { startedAt: '2026-11-01T00:00:00.000Z', lastRunAt: '2026-11-25T09:20:00.000Z', cadence: 'month', now: '2026-11-25T10:00:00.000Z' }
    const w = mountCard({ ...base, directory: { ...base.directory, check }, billedLane: { availability: 'present', arms: [] } })
    expect(w.find('[data-testid="reporting-line-check"]').text()).toBe('Full directory check started 1 Nov (monthly). Last run 40m ago.')
  })

  it('asks for the groups with no cache stamp', () => {
    mountCard({ ...base, billedLane: { availability: 'present', arms: [] } })
    expect(asked!.query._v).toBeUndefined()
  })

  it('a saved setting stamps the request, so the groups are never read from the minute-old browser copy', () => {
    useReportingLineStamp().value = '2026-07-02T09:00:00Z'
    mountCard({ ...base, billedLane: { availability: 'present', arms: [] } })
    expect(asked!.query._v).toBe('2026-07-02T09:00:00Z')
  })

  it('a parent redrawing with the same window does not change the query, so the groups are not fetched again', async () => {
    let queryRef: { value: Record<string, string> } | null = null
    vi.stubGlobal('useSession', () => ({ session: ref({ role: 'member' }) }))
    vi.stubGlobal('useLazyFetch', (_url: unknown, opts: { query: { value: Record<string, string> } }) => {
      queryRef = opts.query
      return { data: ref({ ...base, billedLane: { availability: 'present', arms: [] } }), error: ref(null), refresh: vi.fn(), status: ref('success') }
    })
    const w = mount(Card, { props: { endpoint: '/api/v1/me/reporting-lines', params: { month: undefined, from: undefined, to: undefined } } })
    const first = queryRef!.value
    expect(first).toEqual({ axis: 'manager' })
    await w.setProps({ params: { month: undefined, from: undefined, to: undefined } })
    expect(queryRef!.value).toBe(first)
    await w.setProps({ params: { month: '2026-11' } })
    expect(queryRef!.value).toEqual({ month: '2026-11', axis: 'manager' })
    expect(queryRef!.value).not.toBe(first)
  })

  it('an empty directory says what is true: no one has a chain, and charges with no person stay in their own row', () => {
    const w = mountCard({ ...base, directory: { read: false, builtAt: null }, billedLane: { availability: 'present', arms: [] } })
    const note = w.find('[data-testid="reporting-line-no-directory"]').text()
    expect(note).toContain('No reporting lines have been built')
    expect(note).not.toContain('holds no people')
    expect(note).toContain('Not tied to a person')
    expect(note).not.toContain('first group')
    expect(note).not.toContain('has not been read')
  })

  it('the job-function field is not chosen on the report: no select, no Save, only a link for a platform admin', async () => {
    const w = mountCard({ ...base, billedLane: { availability: 'present', arms: [] } })
    await w.find('[data-testid="reporting-line-axis-job-function"]').trigger('click')
    expect(w.find('[data-testid="reporting-line-field-select"]').exists()).toBe(false)
    expect(w.find('[data-testid="reporting-line-field-save"]').exists()).toBe(false)
    expect(w.find('[data-testid="reporting-line-field"]').text()).toContain('Job function comes from the directory’s job title.')
    expect(w.find('[data-testid="reporting-line-field-link"]').text()).toBe('Change in Settings.')
  })

  it('a reader who is not a platform admin sees the sentence but no link', async () => {
    const w = mountCard({ ...base, billedLane: { availability: 'present', arms: [] } }, 'developer')
    await w.find('[data-testid="reporting-line-axis-job-function"]').trigger('click')
    expect(w.find('[data-testid="reporting-line-field"]').text()).toContain('Job function comes from the directory’s job title.')
    expect(w.find('[data-testid="reporting-line-field-link"]').exists()).toBe(false)
  })

  it('the heading is "By reporting line" with "today’s reporting lines" as its subtitle', () => {
    const w = mountCard({ ...base, billedLane: { availability: 'present', arms: [] } })
    expect(w.text()).not.toContain('By reporting line by today')
    expect(w.text()).toContain('By reporting line')
    expect(w.find('[data-testid="reporting-line-basis"]').text()).toBe('today’s reporting lines')
  })

  it('the breadcrumb starts at "All managers", not "Top of chart"', () => {
    const w = mountCard({ ...base, billedLane: { availability: 'present', arms: [] } })
    const trail = w.find('[data-testid="reporting-line-trail"]')
    expect(trail.text()).toContain('All managers')
    expect(w.text()).not.toContain('Top of chart')
  })

  it('the group count and the share words are one header line above the table', () => {
    const w = mountCard({
      ...base,
      people: { total: 3, totalUsd: 0, matched: 3, restUsd: 0, nextCursor: null },
      billedLane: { availability: 'present', arms: [] },
    })
    expect(w.find('[data-testid="people-count"]').text()).toContain('3 groups · share of the report total')
    expect(w.text()).not.toContain('managers and people')
  })
})
