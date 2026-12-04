// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import NeedsTaggingPanel from '../../../app/components/home/NeedsTaggingPanel.vue'
import type { WorklistDay, WorklistSession } from '../../../shared/schemas/worklist'
import { stubServerClock } from '../../helpers/server-clock'

const session = (id: string, cost: string, instance: string): WorklistSession => ({
  session_id: id,
  instance_id: instance,
  device_name: null,
  session_first: '2026-07-20T09:00:00.000Z',
  session_last: '2026-07-20T10:00:00.000Z',
  first_event: '2026-07-20T09:00:00.000Z',
  last_event: '2026-07-20T10:00:00.000Z',
  tokens: 25_000,
  cost_usd: cost,
  activity: null,
  tool: 'claude-code',
})
const day = (id: string, d: string, cost: string): WorklistDay => ({
  id,
  day: d,
  tool: 'copilot-cli',
  cost_usd: cost,
  tokens: 0,
})

const SESSIONS = [session('conv-a', '0.40', 'dev-1'), session('conv-b', '0.60', 'dev-1'), session('conv-c', '0.10', 'dev-2')]
const DAYS = [day('day-1', '2026-07-24', '38.84'), day('day-2', '2026-07-23', '0.69')]
const SUMMARY = { untagged_cost_usd: '40.63', needs_tagging_count: 5, needs_tagging_sessions: 3, needs_tagging_days: 2 }

const HARBOUR = '9a1e0000-0000-4000-8000-000000000001'
const ATLAS = '9a1e0000-0000-4000-8000-000000000002'
const SUGGESTIONS = {
  devices: [
    { instance_id: 'dev-1', project_id: HARBOUR, project_code: 'HARBOUR', project_name: 'Harbour Portal', matched: 8, of: 9 },
  ],
  tool_days: [{ tool: 'copilot-cli', project_id: ATLAS, project_code: 'ATLAS', project_name: 'Atlas', matched: 5, of: 6 }],
}

const global = {
  stubs: {
    UiCard: { template: '<div><slot /></div>' },
    UiEyebrow: { template: '<div><slot /></div>' },
    UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
    UsageModelBadge: { props: ['byModel'], template: '<span />' },
    Icon: { props: ['name'], template: '<i />' },
  },
}

function mountPanel(overrides: Record<string, unknown> = {}) {
  return mount(NeedsTaggingPanel, {
    props: {
      sessions: SESSIONS,
      unaccounted: DAYS,
      dismissed: { sessions: [], unaccounted: [] },
      summary: SUMMARY,
      ...overrides,
    },
    global,
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  stubServerClock('2026-07-25T12:00:00Z')
})

describe('NeedsTaggingPanel: suggested projects', () => {
  it('shows nothing extra when there are no suggestions', () => {
    vi.stubGlobal('$fetch', vi.fn())
    const w = mountPanel()
    expect(w.find('[data-testid="suggestions-banner"]').exists()).toBe(false)
    expect(w.find('[data-testid="accept-conv-a"]').exists()).toBe(false)
    expect(w.find('[data-testid="tag-conv-a"]').exists()).toBe(true)
  })

  it('draws the reason on a suggested row only, and keeps Tag on every row', () => {
    vi.stubGlobal('$fetch', vi.fn())
    const w = mountPanel({ suggestions: SUGGESTIONS })
    expect(w.find('[data-testid="suggestion-conv-a"]').text()).toContain('HARBOUR')
    expect(w.find('[data-testid="suggestion-conv-a"]').text()).toContain('8 of your 9 sessions')
    expect(w.find('[data-testid="accept-conv-a"]').exists()).toBe(true)
    expect(w.find('[data-testid="tag-conv-a"]').exists()).toBe(true)
    expect(w.find('[data-testid="suggestion-conv-c"]').exists()).toBe(false)
    expect(w.find('[data-testid="accept-conv-c"]').exists()).toBe(false)
  })

  it('tags nothing until a click, and Accept tags exactly that row to that project', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'tag', total: 1, kept_on_ended: 0 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel({ suggestions: SUGGESTIONS })
    expect(fetchMock).not.toHaveBeenCalled()
    await w.find('[data-testid="accept-conv-a"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![1].body).toEqual({
      action: 'tag', project_id: HARBOUR, sessions: ['conv-a'], unaccounted: [], only_undecided: true,
    })
    expect(w.emitted('changed')).toBeTruthy()
  })

  it('Accept these N makes one call per project, covers suggested rows only, and reports each project', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_u: string, o: { body: { sessions: string[]; unaccounted: string[] } }) => ({
      action: 'tag', total: o.body.sessions.length + o.body.unaccounted.length, kept_on_ended: 0,
    }))
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel({ suggestions: SUGGESTIONS })
    expect(w.find('[data-testid="suggestions-banner"]').text()).toContain('4 have a suggestion')
    await w.find('[data-testid="suggestions-accept-all"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const bodies = fetchMock.mock.calls.map((c) => c[1].body)
    expect(bodies).toContainEqual({ action: 'tag', project_id: HARBOUR, sessions: ['conv-a', 'conv-b'], unaccounted: [], only_undecided: true })
    expect(bodies).toContainEqual({ action: 'tag', project_id: ATLAS, sessions: [], unaccounted: ['day-1', 'day-2'], only_undecided: true })
    expect(bodies.some((b) => b.sessions.includes('conv-c'))).toBe(false)
    expect(w.find('[data-testid="suggestions-report-HARBOUR"]').text()).toContain('2 tagged to HARBOUR')
    expect(w.find('[data-testid="suggestions-report-ATLAS"]').text()).toContain('2 tagged to ATLAS')
  })

  it('says how many rows were left alone because they were decided elsewhere', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_u: string, o: { body: { sessions: string[]; unaccounted: string[] } }) => ({
      action: 'tag', total: 1, kept_on_ended: 0, skipped_decided: o.body.sessions.length + o.body.unaccounted.length - 1,
    }))
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel({ suggestions: SUGGESTIONS })
    await w.find('[data-testid="suggestions-accept-all"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="suggestions-report-skipped"]').text()).toContain('2 were already decided elsewhere')
  })

  it('one failing project is reported and does not stop the others', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_u: string, o: { body: { project_id: string } }) => {
      if (o.body.project_id === HARBOUR) throw { statusCode: 403, data: { detail: 'not a member' } }
      return { action: 'tag', total: 2, kept_on_ended: 0 }
    })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel({ suggestions: SUGGESTIONS })
    await w.find('[data-testid="suggestions-accept-all"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(w.find('[data-testid="suggestions-report-HARBOUR"]').text()).toContain('0 tagged')
    expect(w.find('[data-testid="suggestions-report-ATLAS"]').text()).toContain('2 tagged to ATLAS')
  })

  it('"Select the N with a suggestion" selects only suggested rows', async () => {
    vi.stubGlobal('$fetch', vi.fn())
    const w = mountPanel({ suggestions: SUGGESTIONS })
    await w.find('[data-testid="worklist-select-suggested"]').trigger('click')
    expect(w.find('[data-testid="worklist-action-bar"]').text()).toContain('4 selected')
  })
})
