// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { stubActivityCardEnv } from '../../helpers/activity-card-env'
import ActivityCard from '../../../app/components/me/ActivityCard.vue'
import type { ActivityListResponse, ActivityRow } from '../../../shared/schemas/activity'

const M365_TIMED: ActivityRow = {
  kind: 'm365-session',
  id: '9a1e0000-0000-4000-8000-0000000009c1',
  day: '2026-03-12',
  tool: 'm365-copilot',
  project_id: null,
  project_code: null,
  project_display_name: null,
  activity: null,
  tokens: null,
  credits: '3000.0000',
  cost_usd: '0.00',
  attributed: false,
  cursor: 'cur-1',
  ts_first: '2026-03-12T10:00:00.000Z',
  ts_last: '2026-03-12T10:30:00.000Z',
  dismissed: false,
}
const M365_UNTIMED: ActivityRow = { ...M365_TIMED, id: '9a1e0000-0000-4000-8000-0000000009c2', cursor: 'cur-2', ts_first: null, ts_last: null }

const page = (rows: ActivityRow[]): ActivityListResponse => ({ rows, next_cursor: null, has_more: false })

const STUBS = {
  UiCard: { template: '<div data-stub="card"><slot /></div>' },
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiEmptyState: { template: '<div data-stub="empty" />' },
  UiToolPill: true,
  UsageModelBadge: true,
  Icon: true,
}
const MOCKS = {
  fmtUsd: (n: number | string) => `$${Number(n).toFixed(2)}`,
  fmtTokens: (n: number) => String(n),
  fmtTimeAgo: () => '2 hours ago',
}

async function mountCard(rows: ActivityRow[], features: string[] = ['m365-copilot'], m365Coverage?: 'per-person' | 'company' | 'none') {
  stubActivityCardEnv({ features, m365Coverage })
  vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(page(rows)))
  vi.stubGlobal('fmtTimeAgo', MOCKS.fmtTimeAgo)
  const wrapper = mount(ActivityCard, { props: {}, global: { stubs: STUBS, mocks: MOCKS } })
  await flushPromises()
  return wrapper
}

beforeEach(() => vi.unstubAllGlobals())

describe('ActivityCard: Microsoft sessions', () => {
  it('shows credits and "not reported" tokens, and the time Microsoft reported', async () => {
    const w = await mountCard([M365_TIMED])
    const row = w.find(`[data-testid="activity-row-${M365_TIMED.id}"]`)
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('Microsoft 365 Copilot')
    expect(row.text()).toContain('3,000 credits')
    expect(row.text()).toContain('not reported')
    expect(row.text()).toContain('2 hours ago')
    expect(row.text()).not.toMatch(/\b0 tokens\b/)
  })

  it('says "time not reported" when Microsoft reported no time, with the UTC day', async () => {
    const w = await mountCard([M365_UNTIMED])
    expect(w.find(`[data-testid="activity-row-${M365_UNTIMED.id}"]`).text()).toContain('time not reported')
  })

  it('has no Details button, and Tag emits the target with the assign route and credits', async () => {
    const w = await mountCard([M365_TIMED])
    expect(w.find(`[data-testid="details-${M365_TIMED.id}"]`).exists()).toBe(false)
    await w.find(`[data-testid="retag-${M365_TIMED.id}"]`).trigger('click')
    expect(w.emitted('retag')![0]![0]).toMatchObject({
      session_id: M365_TIMED.id,
      tool: 'm365-copilot',
      subject_kind: 'session',
      credits: '3000.0000',
      assign_url: `/api/v1/me/m365/sessions/${M365_TIMED.id}/assign`,
    })
  })

  it('offers the Microsoft filter option only while the switch is on', async () => {
    const on = await mountCard([M365_TIMED])
    expect(on.find('[data-testid="activity-filter-kind"] option[value="m365-session"]').exists()).toBe(true)
    const off = await mountCard([], [])
    expect(off.find('[data-testid="activity-filter-kind"] option[value="m365-session"]').exists()).toBe(false)
  })
  it('offers no Microsoft filter until a tenant is connected, with the switch on (issue 743)', async () => {
    const none = await mountCard([], ['m365-copilot'], 'none')
    expect(none.find('[data-testid="activity-filter-kind"] option[value="m365-session"]').exists()).toBe(false)
    const company = await mountCard([], ['m365-copilot'], 'company')
    expect(company.find('[data-testid="activity-filter-kind"] option[value="m365-session"]').exists()).toBe(true)
  })


  it('a session of a month with no credit price reads "not priced yet", never $0.00 (D11)', async () => {
    const unpriced = { ...M365_TIMED, cost_usd: '0.00', dollars_incomplete: 'dollars incomplete: no credit price for 2026-07' } as ActivityRow
    const w = await mountCard([unpriced])
    const row = w.find(`[data-testid="activity-row-${M365_TIMED.id}"]`)
    expect(row.find(`[data-testid="activity-unpriced-${M365_TIMED.id}"]`).text()).toBe('not priced yet')
    expect(row.text()).not.toContain('$0.00')
  })
})
