// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ProviderDayDetailDrawer from '../../../app/components/provider-day/DetailDrawer.vue'
import type { ProviderDayDetail } from '../../../shared/schemas/provider-day'

const OBSERVED: ProviderDayDetail = {
  id: '11111111-1111-4111-8111-111111111111',
  day: '2026-07-15',
  tool: 'claude-code',
  project_id: null,
  project_code: null,
  project_display_name: null,
  activity: null,
  dismissed: false,
  unallocated_cost_usd: '20.00',
  unallocated_tokens: 5_000,
  provider_cost_usd: '50.00',
  tokens: 100_000,
  requests: 42,
  web_search_requests: 6,
  source_count: 2,
  detail_state: 'observed',
  by_model: [
    { model: 'claude-opus-4', cost_usd: '40.00', tokens: 10_000, requests: 30, null_model_reason: null },
    { model: 'claude-sonnet-4', cost_usd: '10.00', tokens: 90_000, requests: 12, null_model_reason: null },
  ],
  by_token_type: [
    { token_type: 'input', tokens: 20_000 },
    { token_type: 'output', tokens: 10_000 },
    { token_type: 'cache-read', tokens: 60_000 },
    { token_type: 'cache-write', tokens: 10_000 },
  ],
}

const AWAITING: ProviderDayDetail = {
  ...OBSERVED,
  unallocated_cost_usd: '42.50',
  provider_cost_usd: null,
  tokens: 0,
  requests: 0,
  web_search_requests: null,
  source_count: 0,
  detail_state: 'awaiting-provider-detail',
  by_model: [
    { model: null, cost_usd: '42.50', tokens: 1_234, requests: null, null_model_reason: 'awaiting-provider-detail' },
  ],
  by_token_type: [],
}

const RETIRED: ProviderDayDetail = {
  ...OBSERVED,
  project_id: 'p-1',
  project_code: 'Q3-BRIEF',
  project_display_name: 'Q3 Results Briefing',
  activity: 'review',
  dismissed: true,
  unallocated_cost_usd: '20.00',
  provider_cost_usd: null,
  tokens: 0,
  requests: 0,
  web_search_requests: null,
  source_count: 0,
  detail_state: 'retired',
  detail_note: 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.',
  by_model: [{ model: null, cost_usd: '20.00', tokens: 0, requests: null, null_model_reason: 'retired' }],
  by_token_type: [],
}

const COST_NOT_YET_DERIVED: ProviderDayDetail = {
  ...OBSERVED,
  provider_cost_usd: null,
  by_model: [
    { model: 'claude-opus-4', cost_usd: '40.00', tokens: 10_000, requests: 30, null_model_reason: null },
    { model: 'claude-sonnet-4', cost_usd: null, tokens: 90_000, requests: 12, null_model_reason: null },
  ],
}

const DAY_GRAIN: ProviderDayDetail = {
  ...OBSERVED,
  tool: 'copilot-cli',
  unallocated_cost_usd: '9.00',
  provider_cost_usd: '9.00',
  tokens: 0,
  requests: 12,
  web_search_requests: null,
  source_count: 1,
  detail_state: 'observed',
  by_model: [
    { model: null, cost_usd: '9.00', tokens: 0, requests: null, null_model_reason: 'provider-reports-day-grain' },
    { model: 'gpt-5', cost_usd: null, tokens: null, requests: 12, null_model_reason: null },
  ],
  by_token_type: [],
}

const global = {
  stubs: {
    Icon: true,
    UiEyebrow: { template: '<div><slot /></div>' },
    UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
    ChartsDonutChart: { props: ['slices'], template: '<div data-testid="stub-donut" />' },
  },
}

const ID = OBSERVED.id

function open(payload: ProviderDayDetail) {
  const fetchMock = vi.fn().mockResolvedValue(payload)
  vi.stubGlobal('$fetch', fetchMock)
  return { fetchMock, wrapper: mount(ProviderDayDetailDrawer, { props: { recordId: ID }, global }) }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('ProviderDayDetailDrawer', () => {
  it('a day older than the floor keeps its amount and shows the note where the model and token lanes were', async () => {
    const { wrapper } = open(RETIRED)
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-day-unallocated"]').text()).toContain('20.00')
    expect(wrapper.find('[data-testid="provider-day-detail-retired"]').text()).toContain('kept for 13 months')
    expect(wrapper.text()).toContain('Q3-BRIEF')
    expect(wrapper.text()).toContain('review')
    expect(wrapper.text()).toContain('Dismissed')
    expect(wrapper.find('[data-testid="provider-day-detail-models"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="provider-day-detail-lanes"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="provider-day-detail-model-table"]').exists()).toBe(false)
  })

  it('renders nothing and never fetches when closed', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(ProviderDayDetailDrawer, { props: { recordId: null }, global })
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-day-detail-drawer"]').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetches the day endpoint and renders the observed breakdown', async () => {
    const { fetchMock, wrapper } = open(OBSERVED)
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/me/unaccounted/${ID}`)
    expect(wrapper.find('[data-testid="provider-day-detail-drawer"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('2026-07-15')

    expect(wrapper.find('[data-testid="provider-day-unallocated"]').text()).toContain('$20.00')
    expect(wrapper.find('[data-testid="provider-day-requests"]').text()).toContain('42')
    expect(wrapper.find('[data-testid="provider-day-web-searches"]').text()).toContain('6')

    const lanes = wrapper.find('[data-testid="provider-day-detail-lanes"]')
    expect(lanes.exists()).toBe(true)
    expect(lanes.text()).toContain('Cache read')
    expect(lanes.text()).toContain('Cache write')
    expect(lanes.text()).not.toContain('$')

    const table = wrapper.find('[data-testid="provider-day-detail-model-table"]')
    expect(table.text()).toContain('$40.00')
    expect(table.text()).toContain('$10.00')
    expect(table.text()).toContain('Opus')
    expect(table.text()).toContain('Sonnet')
  })

  it('shows the provider total only when it differs from the residual', async () => {
    const { wrapper } = open(OBSERVED)
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-day-provider-total"]').text()).toContain('$50.00')

    vi.restoreAllMocks()
    const same = { ...OBSERVED, unallocated_cost_usd: '50.00' }
    const { wrapper: w2 } = open(same)
    await flushPromises()
    expect(w2.find('[data-testid="provider-day-provider-total"]').exists()).toBe(false)
    expect(w2.find('[data-testid="provider-day-unallocated"]').text()).toContain('$50.00')
  })

  it('labels the transient bucket differently from the structural one', async () => {
    const { wrapper } = open(AWAITING)
    await flushPromises()
    const transientText = wrapper.find('[data-testid="provider-day-detail-model-table"]').text()
    expect(transientText).toContain('Awaiting provider detail')
    expect(transientText).toContain('$42.50')
    expect(transientText).not.toContain('$0.00')

    vi.restoreAllMocks()
    const { wrapper: w2 } = open(DAY_GRAIN)
    await flushPromises()
    const structuralText = w2.find('[data-testid="provider-day-detail-model-table"]').text()
    expect(structuralText).toContain('Reported at day grain')
    expect(structuralText).not.toContain('Awaiting provider detail')
  })

  it('keeps Copilot day-grain money out of its model row', async () => {
    const { wrapper } = open(DAY_GRAIN)
    await flushPromises()
    const table = wrapper.find('[data-testid="provider-day-detail-model-table"]')
    expect(table.text()).toContain('Reported at day grain')
    expect(table.text()).toContain('$9.00')
    expect(table.text()).toContain('GPT-5')
    expect(table.text()).toContain('12')
    expect(table.text()).not.toContain('$0.00')

    const cells = wrapper.find('[data-testid="provider-day-model-gpt-5"]').findAll('td')
    expect(cells[2]!.text()).toBe('12')
    expect(cells[1]!.text()).toBe('—')
    expect(cells[3]!.text()).toBe('—')
    const bucket = wrapper
      .find('[data-testid="provider-day-model-bucket:provider-reports-day-grain"]')
      .findAll('td')
    expect(bucket[2]!.text()).toBe('—')
  })

  it('renders a measured zero as 0, and only a genuinely absent value as em-dash', async () => {
    const payload: ProviderDayDetail = {
      ...OBSERVED,
      by_model: [
        { model: 'claude-opus-4', cost_usd: '40.00', tokens: 0, requests: 0, null_model_reason: null },
        { model: 'claude-sonnet-4', cost_usd: null, tokens: null, requests: null, null_model_reason: null },
      ],
    }
    const { wrapper } = open(payload)
    await flushPromises()

    const measured = wrapper.find('[data-testid="provider-day-model-claude-opus-4"]').findAll('td')
    expect(measured[1]!.text()).toBe('0')
    expect(measured[2]!.text()).toBe('0')

    const absent = wrapper.find('[data-testid="provider-day-model-claude-sonnet-4"]').findAll('td')
    expect(absent[1]!.text()).toBe('—')
    expect(absent[2]!.text()).toBe('—')
    expect(absent[3]!.text()).toBe('—')
  })

  it('discloses a multi-org teammate-day, and stays silent on a single-org one', async () => {
    const { wrapper } = open(OBSERVED)
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-day-source-count"]').text()).toContain('2')

    vi.restoreAllMocks()
    const { wrapper: w2 } = open({ ...OBSERVED, source_count: 1 })
    await flushPromises()
    expect(w2.find('[data-testid="provider-day-source-count"]').exists()).toBe(false)
  })

  it('omits the sections it has no data for, without explaining them', async () => {
    const { wrapper } = open(OBSERVED)
    await flushPromises()
    const text = wrapper.text()

    expect(wrapper.find('[data-testid="session-detail-aux"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="provider-day-detail-cache"]').exists()).toBe(false)
    expect(text).not.toContain('Duration')
    expect(text).not.toContain('Conversation vs harness')
    expect(text).not.toContain('Cache economics')
    expect(text).not.toContain('Caching saved')
    expect(text).not.toMatch(/not available|isn’t available|is not available|no session id|unavailable for/i)
  })

  it('surfaces a fetch error inline and emits close', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue(new Error('boom')))
    const wrapper = mount(ProviderDayDetailDrawer, { props: { recordId: ID }, global })
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-day-detail-error"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="provider-day-detail-model-table"]').exists()).toBe(false)

    await wrapper.find('[data-testid="provider-day-detail-close"]').trigger('click')
    expect(wrapper.emitted('close')).toBeTruthy()
  })

  it('shows an underived per-model cost as unknown, never as $0.00', async () => {
    const { wrapper } = open(COST_NOT_YET_DERIVED)
    await flushPromises()

    const table = wrapper.find('[data-testid="provider-day-detail-model-table"]')
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('$40.00')
    expect(table.text()).not.toContain('$0.00')
    expect(table.text()).toContain('90.0K')

    const donut = wrapper.findComponent('[data-testid="stub-donut"]')
    expect(donut.props('slices')).toHaveLength(1)
    expect((donut.props('slices') as { label: string }[])[0]!.label).toContain('Opus 4')
  })
})

describe('ProviderDayDetailDrawer: counts towards (issue 676)', () => {
  it('without the field there is no such section', async () => {
    const { wrapper } = open(OBSERVED)
    await flushPromises()
    expect(wrapper.find('[data-testid="provider-day-counts-towards"]').exists()).toBe(false)
  })

  it("says the person's default placed it", async () => {
    const { wrapper } = open({
      ...OBSERVED,
      counts_towards: {
        parts: [
          { basis: 'own-default', project_id: 'p-9', project_code: 'Q3-BRIEF', project_display_name: 'Q3 Results Briefing', project_ended: false, pct: 100 },
        ],
        frozen_project: null,
      },
    })
    await flushPromises()
    const section = wrapper.find('[data-testid="provider-day-counts-towards"]')
    expect(section.text()).toContain('Q3 Results Briefing')
    expect(section.text()).toContain('your default')
    expect(section.find('[data-testid="counts-towards-frozen"]').exists()).toBe(false)
  })
})
