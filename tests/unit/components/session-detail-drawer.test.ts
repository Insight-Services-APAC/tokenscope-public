// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import SessionDetailDrawer from '../../../app/components/session/DetailDrawer.vue'
import type { SessionDetail } from '../../../shared/schemas/usage'

const DETAIL: SessionDetail = {
  session_id: 'conv-abc-123',
  instance_id: 'inst-1',
  device_name: null,
  tool: 'claude-code',
  project_id: 'proj-1',
  project_code: 'ACME-1',
  project_display_name: 'Acme Platform',
  activity: 'Research',
  ts_start: '2026-07-18T09:00:00.000Z',
  ts_last: '2026-07-18T09:42:00.000Z',
  record_count: 37,
  span_count: 12,
  tokens: 1_250_000,
  cost_usd: '4.20',
  priced_per_lane: true,
  lane_pricing: 'recorded',
  lane_pricing_note: null,
  matrix: [
    { model: 'claude-opus-4', token_type: 'input', tokens: 200_000, cost_usd: '1.50' },
    { model: 'claude-opus-4', token_type: 'output', tokens: 50_000, cost_usd: '1.20' },
    { model: 'claude-opus-4', token_type: 'cache-read', tokens: 900_000, cost_usd: '0.90' },
    { model: 'claude-sonnet-4', token_type: 'input', tokens: 80_000, cost_usd: '0.40' },
    { model: 'claude-sonnet-4', token_type: 'output', tokens: 20_000, cost_usd: '0.20' },
  ],
  by_model: [
    { model: 'claude-opus-4', tokens: 1_150_000, cost_usd: '3.60' },
    { model: 'claude-sonnet-4', tokens: 100_000, cost_usd: '0.60' },
  ],
  by_token_type: [
    { token_type: 'input', tokens: 280_000, cost_usd: '1.90' },
    { token_type: 'output', tokens: 70_000, cost_usd: '1.40' },
    { token_type: 'cache-read', tokens: 900_000, cost_usd: '0.90' },
  ],
  by_query_source: [
    { query_source: 'repl_main_thread', tokens: 1_100_000, cost_usd: '3.80' },
    { query_source: 'compact', tokens: 150_000, cost_usd: '0.40' },
  ],
  cache: { read_tokens: 900_000, write_tokens: 100_000, input_tokens: 280_000, hit_ratio: 0.76, savings_usd: '2.10' },
  fidelity: { tier1_cost_usd: '4.00', tier2_cost_usd: '0.20' },
}

const global = {
  stubs: {
    Icon: true,
    UsageModelBadge: true,
    UiEyebrow: { template: '<div><slot /></div>' },
    UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
    ChartsDonutChart: { props: ['slices'], template: '<div data-testid="stub-donut" />' },
  },
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('SessionDetailDrawer', () => {
  it('renders nothing and never fetches when closed', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: null }, global })
    await flushPromises()
    expect(wrapper.find('[data-testid="session-detail-drawer"]').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetches the session endpoint and renders the breakdown when opened', async () => {
    const fetchMock = vi.fn().mockResolvedValue(DETAIL)
    vi.stubGlobal('$fetch', fetchMock)
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/sessions/conv-abc-123')
    expect(wrapper.find('[data-testid="session-detail-summary"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-detail-summary"]').text()).toContain('$4.20')
    expect(wrapper.text()).toContain('ACME-1')
    expect(wrapper.text()).toContain('Research')
    expect(wrapper.find('[data-testid="session-detail-lanes"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-detail-matrix"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-detail-cache"]').text()).toContain('$2.10')
    expect(wrapper.find('[data-testid="session-detail-aux"]').text()).toContain('Your conversation')
  })

  it('places matrix cell costs and blanks unused lanes', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(DETAIL))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()

    const matrix = wrapper.find('[data-testid="session-detail-matrix"]')
    const rows = matrix.findAll('tbody tr')
    expect(rows).toHaveLength(2)
    const sonnetRow = rows.find((r) => r.text().includes('0.60'))!
    expect(sonnetRow).toBeTruthy()
    expect(sonnetRow.text()).toContain('—')
  })

  const CREDIT_DETAIL: SessionDetail = {
    ...DETAIL,
    session_id: 'conv-copilot-1',
    tool: 'copilot-cli',
    cost_usd: '53.54',
    priced_per_lane: false,
    lane_pricing: 'credits',
    lane_pricing_note:
      'This provider bills in credits per request, not per token lane, so this session’s cost cannot be split across these lanes.',
    matrix: [
      { model: 'gpt-5-codex', token_type: 'input', tokens: 120_000, cost_usd: null },
      { model: 'gpt-5-codex', token_type: 'output', tokens: 8_000, cost_usd: null },
      { model: 'gpt-5-codex', token_type: 'cache-read', tokens: 900_000, cost_usd: null },
    ],
    by_model: [{ model: 'gpt-5-codex', tokens: 1_028_000, cost_usd: '53.54' }],
    by_token_type: [
      { token_type: 'input', tokens: 120_000, cost_usd: null },
      { token_type: 'output', tokens: 8_000, cost_usd: null },
      { token_type: 'cache-read', tokens: 900_000, cost_usd: null },
    ],
    cache: { read_tokens: 900_000, write_tokens: 0, input_tokens: 120_000, hit_ratio: 0.88, savings_usd: null },
  }

  it('T16: a credit-priced session renders no per-lane price — and no $0.00', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(CREDIT_DETAIL))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-copilot-1' }, global })
    await flushPromises()

    const lanes = wrapper.find('[data-testid="session-detail-lanes"]')
    expect(lanes.exists()).toBe(true)
    expect(lanes.text()).not.toContain('$0.00')
    expect(lanes.text()).not.toMatch(/\$\d/)
    expect(wrapper.find('[data-testid="session-detail-summary"]').text()).toContain('$53.54')
    const note = wrapper.find('[data-testid="session-detail-lanes-note"]')
    expect(note.exists()).toBe(true)
    expect(note.attributes('data-pricing')).toBe('credits')
    expect(note.text()).toContain('bills in credits per request')
  })

  it('T16: the token bars still render, sized by TOKENS', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(CREDIT_DETAIL))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-copilot-1' }, global })
    await flushPromises()

    const read = wrapper.find('[data-testid="session-detail-lane-cache-read"]')
    expect(read.exists()).toBe(true)
    expect(read.text()).toContain('Cache read')
    expect(read.find('div.bg-brand-harmony').attributes('style')).toContain('width: 100%')
    const input = wrapper.find('[data-testid="session-detail-lane-input"]')
    const inputWidth = input.find('div.bg-brand-harmony').attributes('style')!
    expect(inputWidth).not.toContain('width: 100%')
    expect(inputWidth).not.toContain('width: 0%')
  })

  it('T16: a token-priced session still shows money per lane (no over-correction)', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(DETAIL))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    const lanes = wrapper.find('[data-testid="session-detail-lanes"]')
    expect(lanes.text()).toContain('$1.90')
    expect(wrapper.find('[data-testid="session-detail-lanes-note"]').exists()).toBe(false)
  })

  it('a credit-billed session with no credits reads the capability copy in place of $0.00', async () => {
    const note = 'GitHub bills credits per request and prices the person-day, so a session that carried no credits is priced at the day, not on its own.'
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ ...CREDIT_DETAIL, cost_usd: '0.00', cost_note: note }))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-copilot-1' }, global })
    await flushPromises()
    const summary = wrapper.find('[data-testid="session-detail-summary"]')
    expect(summary.find('[data-testid="session-detail-cost-day"]').text()).toBe('priced at the day')
    expect(summary.text()).not.toContain('$0.00')
    expect(wrapper.find('[data-testid="session-detail-cost-note"]').text()).toBe(note)
  })

  it('a session that cost a fraction of a cent reads under $0.01, not $0.00', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ ...CREDIT_DETAIL, cost_usd: '0.0036', cost_note: null }))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-copilot-1' }, global })
    await flushPromises()
    const summary = wrapper.find('[data-testid="session-detail-summary"]').text()
    expect(summary).toContain('under $0.01')
    expect(summary).not.toContain('$0.00')
  })

  it('a session with credits keeps its dollar cost and shows no note', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ ...CREDIT_DETAIL, cost_note: null }))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-copilot-1' }, global })
    await flushPromises()
    expect(wrapper.find('[data-testid="session-detail-summary"]').text()).toContain('$53.54')
    expect(wrapper.find('[data-testid="session-detail-cost-note"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="session-detail-cost-day"]').exists()).toBe(false)
  })

  it('a Claude Code session priced from the rate card shows lane money and never the credits line', async () => {
    const rateCard: SessionDetail = {
      ...DETAIL,
      priced_per_lane: false,
      lane_pricing: 'rate-card',
      lane_pricing_note: 'Priced at the Anthropic rate card, so these lane figures are indicative.',
    }
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(rateCard))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    const lanes = wrapper.find('[data-testid="session-detail-lanes"]')
    expect(lanes.text()).toContain('$1.90')
    expect(wrapper.text()).not.toContain('bills in credits per request')
    expect(wrapper.find('[data-testid="session-detail-lanes-note"]').text()).toContain('Anthropic rate card')
    expect(wrapper.find('[data-testid="session-detail-matrix"]').text()).toContain('Cost by model')
  })

  it('a session with no lane rates shows the server line, no lane money and no credits claim', async () => {
    const whole: SessionDetail = {
      ...CREDIT_DETAIL,
      tool: 'claude-code',
      lane_pricing: 'whole-session',
      lane_pricing_note: 'The cost of this session is worked out for the session as a whole.',
    }
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(whole))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-copilot-1' }, global })
    await flushPromises()
    const note = wrapper.find('[data-testid="session-detail-lanes-note"]')
    expect(note.text()).toContain('worked out for the session as a whole')
    expect(wrapper.text()).not.toContain('bills in credits per request')
    expect(wrapper.find('[data-testid="session-detail-lanes"]').text()).not.toMatch(/\$\d/)
  })

  it('harness rows read in words, never merge into a duplicate label and never show a code token', async () => {
    const harness: SessionDetail = {
      ...DETAIL,
      by_query_source: [
        { query_source: 'repl_main_thread', tokens: 900, cost_usd: '36.51' },
        { query_source: 'agent:custom', tokens: 60, cost_usd: '2.27' },
        { query_source: 'compact', tokens: 30, cost_usd: '1.18' },
        { query_source: 'away_summary', tokens: 5, cost_usd: '0.06' },
        { query_source: 'prompt_suggestion', tokens: 5, cost_usd: '0.04' },
        { query_source: 'future_one', tokens: 1, cost_usd: '0.01' },
        { query_source: 'future_two', tokens: 1, cost_usd: '0.01' },
      ],
    }
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(harness))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    const rows = wrapper.find('[data-testid="session-detail-aux"]').findAll('li')
    const labels = rows.map((r) => r.find('span').text())
    expect(labels).toEqual([
      'Your conversation',
      'Subagents',
      'Compacting the conversation',
      'Summary while you were away',
      'Prompt suggestions',
      'Other background work',
    ])
    expect(new Set(labels).size).toBe(labels.length)
    expect(wrapper.find('[data-testid="session-detail-aux"]').text()).not.toMatch(/[a-z]_[a-z]/)
  })

  it('surfaces a fetch error inline without crashing', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { detail: 'Conversation not found' } }))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'nope' }, global })
    await flushPromises()
    const err = wrapper.find('[data-testid="session-detail-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain('Conversation not found')
    expect(wrapper.find('[data-testid="session-detail-summary"]').exists()).toBe(false)
  })

  it('emits close when the Close button is clicked', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(DETAIL))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    await wrapper.find('[data-testid="session-detail-close"]').trigger('click')
    expect(wrapper.emitted('close')).toBeTruthy()
  })
})

describe('SessionDetailDrawer: the device (#576)', () => {
  it('shows the device name when it has one, else the tool and short id', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ ...DETAIL, instance_id: '9a1e0000-0000-4000-8000-000000000001', device_name: 'Work laptop' }))
    const named = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    expect(named.find('[data-testid="session-detail-device"]').text()).toBe('Work laptop')

    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ ...DETAIL, instance_id: '9e8d7c6b-0000-4000-8000-000000000002', device_name: null }))
    const plain = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    expect(plain.find('[data-testid="session-detail-device"]').text()).toBe('Claude Code · 9e8d7c6b')
  })
})

describe('SessionDetailDrawer: counts towards (issue 676)', () => {
  it('without the field the project chip is what it was', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(DETAIL))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    expect(wrapper.find('[data-testid="session-detail-counts-towards"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('ACME-1')
  })

  it('a row partly on an ended budget gives the reason it cannot be changed', async () => {
    const detail: SessionDetail = {
      ...DETAIL,
      project_id: null,
      project_code: null,
      project_display_name: null,
      counts_towards: {
        parts: [
          { basis: 'assigned', project_id: 'p-9', project_code: 'Q3-BRIEF', project_display_name: 'Q3 Results Briefing', project_ended: true, pct: 60 },
          { basis: 'none', project_id: null, project_code: null, project_display_name: null, project_ended: false, pct: 40 },
        ],
        frozen_project: { code: 'Q3-BRIEF', display_name: 'Q3 Results Briefing' },
      },
    }
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(detail))
    const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global })
    await flushPromises()
    const section = wrapper.find('[data-testid="session-detail-counts-towards"]')
    expect(section.text()).toContain('60%')
    expect(section.text()).toContain('assigned')
    expect(section.find('[data-testid="counts-towards-frozen"]').text()).toBe(
      "Part of this counts towards Q3 Results Briefing, which has ended; the rest can't be changed.",
    )
    expect(wrapper.text()).not.toContain('Unallocated')
  })

  describe('against the typical session', () => {
    const typical = { month: '2026-07', month_cost_usd: '4.20', spans_months: false, sessions: 12, enough: true, median_usd: '2.00', p90_usd: '6.00', position: 'above-p90', cache_write_dominates: false } as const
    async function open(t: SessionDetail['typical']) {
      vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ ...DETAIL, typical: t }))
      const stubs = { ...global.stubs, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }
      const wrapper = mount(SessionDetailDrawer, { props: { sessionId: 'conv-abc-123' }, global: { stubs } })
      await flushPromises()
      return wrapper
    }

    it("gives the median, the p90 and where this session falls, in the session's own month", async () => {
      const w = await open(typical)
      const line = w.find('[data-testid="session-detail-typical-line"]').text()
      expect(line).toContain('July 2026')
      expect(line).toContain('$2.00')
      expect(line).toContain('$6.00')
      expect(line).toContain('12 sessions')
      expect(line).toContain('at or above the 90th percentile')
      expect(w.find('[data-testid="session-detail-typical-cache"]').exists()).toBe(false)
      expect(w.find('[data-testid="session-detail-typical-month-cost"]').exists()).toBe(false)
    })

    it('says so when the session ran into another month and the comparison uses its cost in the typical month only', async () => {
      const w = await open({ ...typical, month_cost_usd: '1.10', spans_months: true })
      const note = w.find('[data-testid="session-detail-typical-month-cost"]').text()
      expect(note).toContain('$1.10 in July 2026')
      expect(note).toContain('$4.20 in all')
    })

    it('never says the session ran into another month when it sits inside one, whatever the two cost figures are', async () => {
      const w = await open({ ...typical, month_cost_usd: '17.74', spans_months: false })
      expect(w.find('[data-testid="session-detail-typical-month-cost"]').exists()).toBe(false)
      const w2 = await open({ ...typical, month_cost_usd: '1.10', spans_months: false })
      expect(w2.find('[data-testid="session-detail-typical-month-cost"]').exists()).toBe(false)
    })

    it('links the cache advice only when cache writes dominate', async () => {
      const w = await open({ ...typical, cache_write_dominates: true })
      expect(w.find('[data-testid="session-detail-typical-cache"] a').attributes('href')).toBe('/usage/playbook#R3')
    })

    it('says plainly there are too few sessions, with the count, and shows no figures', async () => {
      const w = await open({ month: '2026-07', month_cost_usd: '4.20', spans_months: false, sessions: 3, enough: false, median_usd: null, p90_usd: null, position: null, cache_write_dominates: false })
      const empty = w.find('[data-testid="session-detail-typical-empty"]').text()
      expect(empty).toContain('at least 5')
      expect(empty).toContain('you have 3')
      expect(w.find('[data-testid="session-detail-typical-line"]').exists()).toBe(false)
    })

    it('renders nothing when the server sends no block', async () => {
      const w = await open(undefined)
      expect(w.find('[data-testid="session-detail-typical"]').exists()).toBe(false)
    })
  })
})
