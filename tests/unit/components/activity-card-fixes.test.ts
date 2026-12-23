// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { stubActivityCardEnv } from '../../helpers/activity-card-env'
import ActivityCard from '../../../app/components/me/ActivityCard.vue'
import type { ActivityListResponse, ActivityRow } from '../../../shared/schemas/activity'

const SESSION: ActivityRow = {
  kind: 'session',
  id: 'conv-1234567890ab',
  day: '2026-07-01',
  tool: 'claude-code',
  project_id: 'p1',
  project_code: 'ACME-1',
  project_display_name: 'Acme',
  activity: null,
  tokens: 1000,
  cost_usd: '9.12',
  attributed: true,
  cursor: 'cur-session',
  ts_last: '2026-07-01T11:00:00.000Z',
  ts_first: '2026-07-01T10:00:00.000Z',
  instance_id: 'inst-1',
  device_name: null,
  partly_ended: false,
  ended_project_code: null,
}

const PROVIDER_DAY: ActivityRow = {
  kind: 'provider-day',
  id: '22222222-2222-4222-8222-222222222222',
  day: '2026-06-28',
  tool: 'copilot-cli',
  project_id: 'p1',
  project_code: 'ACME-1',
  project_display_name: 'Acme',
  activity: null,
  tokens: 4000,
  cost_usd: '7.00',
  attributed: true,
  cursor: 'cur-day',
  dismissed: false,
}

const page = (rows: ActivityRow[], over: Partial<ActivityListResponse> = {}): ActivityListResponse => ({
  rows,
  next_cursor: null,
  has_more: false,
  filters: { kind: 'all', tagged: 'all' },
  ...over,
})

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

const mountWith = () => {
  stubActivityCardEnv()
  return mount(ActivityCard, { props: {}, global: { stubs: STUBS, mocks: MOCKS } })
}

function mountCard(rows: ActivityRow[], over: Partial<ActivityListResponse> = {}) {
  const fetchMock = vi.fn().mockResolvedValue(page(rows, over))
  vi.stubGlobal('$fetch', fetchMock)
  return { fetchMock, wrapper: mountWith() }
}

beforeEach(() => vi.unstubAllGlobals())

describe('only the NEWEST request may write to the list', () => {
  it('a slow response from a SUPERSEDED filter cannot overwrite the current one', async () => {
    let releaseStale: (v: ActivityListResponse) => void = () => {}
    const stale = new Promise<ActivityListResponse>((r) => {
      releaseStale = r
    })
    const fetchMock = vi.fn()
    fetchMock.mockReturnValueOnce(stale)
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mountWith()

    fetchMock.mockResolvedValue(page([PROVIDER_DAY]))
    await wrapper.find('[data-testid="activity-filter-kind"]').setValue('provider-day')
    await flushPromises()
    expect(wrapper.findAll('tbody tr')).toHaveLength(1)

    releaseStale(page([SESSION, PROVIDER_DAY]))
    await flushPromises()

    expect(wrapper.findAll('tbody tr')).toHaveLength(1)
    expect(wrapper.find(`[data-testid="activity-row-${SESSION.id}"]`).exists()).toBe(false)
  })

  it('a superseded request FAILING does not raise an error over a good list', async () => {
    let rejectStale: (e: unknown) => void = () => {}
    const stale = new Promise<ActivityListResponse>((_, rej) => {
      rejectStale = rej
    })
    stale.catch(() => {})
    const fetchMock = vi.fn()
    fetchMock.mockReturnValueOnce(stale)
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mountWith()

    fetchMock.mockResolvedValue(page([PROVIDER_DAY]))
    await wrapper.find('[data-testid="activity-filter-kind"]').setValue('provider-day')
    await flushPromises()

    rejectStale(new Error('boom, from a request nobody is waiting for'))
    await flushPromises()

    expect(wrapper.find('[data-testid="activity-error"]').exists()).toBe(false)
    expect(wrapper.findAll('tbody tr')).toHaveLength(1)
  })
})

describe('a token count that was never measured is not a zero', () => {
  it('renders "not reported" when the wire sends no token quantity', async () => {
    const nullTokens = { ...PROVIDER_DAY, tokens: null } as unknown as ActivityRow
    const { wrapper } = mountCard([nullTokens])
    await flushPromises()
    const cell = wrapper.find(`[data-testid="activity-tokens-${PROVIDER_DAY.id}"]`)
    expect(cell.text()).toBe('not reported')
    expect(cell.text()).not.toContain('0')
    expect(cell.attributes('title')).toContain('never measured')
  })

  it('still renders a real count as a number — the fix silences nothing real', async () => {
    const { wrapper } = mountCard([PROVIDER_DAY])
    await flushPromises()
    expect(wrapper.find(`[data-testid="activity-tokens-${PROVIDER_DAY.id}"]`).text()).toBe('4000')
  })
})

describe('the card publishes ONLY `refresh` — it answers no onboarding question', () => {
  it('exposes refresh, and neither `loaded` nor `hasRows`', async () => {
    const { wrapper } = mountCard([SESSION])
    await flushPromises()
    const vm = wrapper.vm as unknown as Record<string, unknown>
    expect(typeof vm.refresh).toBe('function')
    expect(vm.loaded).toBeUndefined()
    expect(vm.hasRows).toBeUndefined()
  })
})

describe('the tool pill names each Copilot tool (issue 1110)', () => {
  it('a coding agent day wears the Copilot coding agent pill, a CLI day the Copilot CLI pill', async () => {
    const agent: ActivityRow = { ...PROVIDER_DAY, id: '33333333-3333-4333-8333-333333333333', tool: 'copilot-agent', cursor: 'cur-agent' }
    const { wrapper } = mountCard([PROVIDER_DAY, agent])
    await flushPromises()
    const pills = wrapper.findAll('ui-tool-pill-stub').map((p) => p.attributes('tool'))
    expect(pills).toEqual(['Cop', 'CopAgent'])
  })

  it('a Microsoft 365 Copilot day is named as itself, with its tokens not reported, never as Claude Code', async () => {
    const id = '44444444-4444-4444-8444-444444444444'
    const m365: ActivityRow = { ...PROVIDER_DAY, id, tool: 'm365-copilot', tokens: 0, cursor: 'cur-m365' }
    const { wrapper } = mountCard([m365])
    await flushPromises()
    expect(wrapper.findAll('ui-tool-pill-stub')).toHaveLength(0)
    expect(wrapper.get(`[data-testid="activity-tool-${id}"]`).text()).toBe('Microsoft 365 Copilot')
    expect(wrapper.get(`[data-testid="activity-tokens-${id}"]`).text()).toBe('not reported')
  })
})
