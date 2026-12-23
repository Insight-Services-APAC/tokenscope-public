// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import NeedsTaggingPanel from '../../../app/components/home/NeedsTaggingPanel.vue'
import type { WorklistDay, WorklistM365Session, WorklistSession } from '../../../shared/schemas/worklist'
import { stubServerClock } from '../../helpers/server-clock'

const session = (id: string, cost: string): WorklistSession => ({
  session_id: id,
  instance_id: null,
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

const SESSIONS = [session('conv-big', '0.40'), session('conv-tiny', '0.01')]
const DAYS = [day('day-1', '2026-07-24', '38.84'), day('day-2', '2026-07-23', '0.69')]
const SUMMARY = {
  untagged_cost_usd: '39.94',
  needs_tagging_count: 4,
  needs_tagging_sessions: 2,
  needs_tagging_days: 2,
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
  vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ action: 'dismiss', total: 1 }))
  stubServerClock('2026-07-25T12:00:00Z')
})

describe('NeedsTaggingPanel — where the money actually is', () => {
  it('keeps OpenAI credits out of the USD-only small selection and visible when tagging', async () => {
    const codexDay = { ...day('codex-day', '2026-07-24', '0.00'), tool: 'codex', openai_credits: '12.3456' }
    const w = mountPanel({ sessions: [], unaccounted: [codexDay] })
    expect(w.get('[data-testid="undecided-total"]').text()).toBe('12.3456 OpenAI credits')
    expect(w.get('[data-testid="unaccounted-row-codex-day"]').text()).toContain('12.3456 OpenAI credits')
    expect(w.find('[data-testid="worklist-select-small"]').exists()).toBe(false)
    await w.get('[data-testid="select-day-codex-day"]').setValue(true)
    expect(w.get('[data-testid="worklist-action-bar"]').text()).toContain('12.3456 OpenAI credits')
    await w.get('[data-testid="worklist-tag-selected"]').trigger('click')
    expect(w.emitted('tagBulk')?.[0]?.[0]).toMatchObject({ openai_credits: 12.3456, cost_usd: 0 })
  })

  it('subtotals each group separately, so a $0.41 session list cannot outrank $39.53 of days', () => {
    const w = mountPanel()
    expect(w.find('[data-testid="sessions-subtotal"]').text()).toContain('$0.41')
    expect(w.find('[data-testid="days-subtotal"]').text()).toContain('$39.53')
  })

  it('counts items (not "sessions") and never claims a hidden tail that does not exist', () => {
    const w = mountPanel()
    expect(w.find('[data-testid="undecided-total"]').exists()).toBe(true)
    expect(w.text()).toContain('4 items')
    expect(w.text()).not.toContain('more this month not shown')
  })

  it('reports a genuine hidden tail per kind', () => {
    const w = mountPanel({ summary: { ...SUMMARY, needs_tagging_count: 9, needs_tagging_sessions: 7 } })
    expect(w.find('[data-testid="sessions-subtotal"]').element.parentElement?.textContent).toContain(
      '5 more this month not shown',
    )
  })
})

describe('NeedsTaggingPanel — selection', () => {
  it('select-all spans both kinds and totals the selection', async () => {
    const w = mountPanel()
    await w.find('[data-testid="worklist-select-all"]').setValue(true)
    expect(w.find('[data-testid="worklist-action-bar"]').text()).toContain('4 selected')
    expect(w.find('[data-testid="worklist-action-bar"]').text()).toContain('$39.94')
  })

  it('shows the header checkbox as indeterminate on a partial selection', async () => {
    const w = mountPanel()
    const all = w.find<HTMLInputElement>('[data-testid="worklist-select-all"]')
    expect(all.element.indeterminate).toBe(false)

    await w.find('[data-testid="select-conv-tiny"]').setValue(true)
    expect(all.element.indeterminate).toBe(true)
    expect(all.element.checked).toBe(false)

    await w.find('[data-testid="worklist-select-all"]').setValue(true)
    expect(all.element.indeterminate).toBe(false)
    expect(all.element.checked).toBe(true)
  })

  it('the de-minimis quick-selector only selects the small ones — it decides nothing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel()
    await w.find('[data-testid="worklist-select-small"]').trigger('click')
    expect(w.find('[data-testid="worklist-action-bar"]').text()).toContain('1 selected')
    expect(w.find('[data-testid="worklist-select-small"]').text()).toContain('Select the 1 under $0.10')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('prunes selected items that a refresh retired, so the count never counts ghosts', async () => {
    const w = mountPanel()
    await w.find('[data-testid="worklist-select-all"]').setValue(true)
    await w.setProps({ sessions: [SESSIONS[0]], unaccounted: [] })
    await flushPromises()
    expect(w.find('[data-testid="worklist-action-bar"]').text()).toContain('1 selected')
  })
})

describe('NeedsTaggingPanel — decisions', () => {
  it('dismisses one session through the bulk endpoint and tells the page to refetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'dismiss', total: 1 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel()
    await w.find('[data-testid="dismiss-conv-tiny"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: { action: 'dismiss', sessions: ['conv-tiny'], unaccounted: [] },
    })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('dismisses a whole selection in one call', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'dismiss', total: 4 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel()
    await w.find('[data-testid="worklist-select-all"]').setValue(true)
    await w.find('[data-testid="worklist-dismiss-selected"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: { action: 'dismiss', sessions: ['conv-big', 'conv-tiny'], unaccounted: ['day-1', 'day-2'] },
    })
  })

  it('hands a bulk tag up to the page rather than saving it here', async () => {
    const w = mountPanel()
    await w.find('[data-testid="worklist-select-all"]').setValue(true)
    await w.find('[data-testid="worklist-tag-selected"]').trigger('click')
    expect(w.emitted('tagBulk')?.[0]?.[0]).toMatchObject({
      sessions: ['conv-big', 'conv-tiny'],
      unaccounted: ['day-1', 'day-2'],
      count: 4,
    })
  })

  it('surfaces a failed decision AND asks for a refetch, so a stale item cannot be retried forever', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { detail: 'not yours' } }))
    const w = mountPanel()
    await w.find('[data-testid="dismiss-conv-tiny"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="worklist-error"]').text()).toContain('not yours')
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('emits the single-item tag targets for the page dialog', async () => {
    const w = mountPanel()
    await w.find('[data-testid="tag-conv-big"]').trigger('click')
    await w.find('[data-testid="unaccounted-tag-day-1"]').trigger('click')
    expect(w.emitted('tagSession')?.[0]?.[0]).toMatchObject({ session_id: 'conv-big' })
    expect(w.emitted('tagDay')?.[0]?.[0]).toMatchObject({ id: 'day-1' })
  })
})

describe('NeedsTaggingPanel — an empty list is not automatically good news', () => {
  const empty = { sessions: [], unaccounted: [], dismissed: { sessions: [], unaccounted: [] } }

  it('congratulates only when the data actually arrived', () => {
    const w = mountPanel({ ...empty, summary: { ...SUMMARY, needs_tagging_count: 0 } })
    expect(w.find('[data-testid="worklist-empty"]').exists()).toBe(true)
    expect(w.find('[data-testid="worklist-unknown"]').exists()).toBe(false)
  })

  it('says it is loading, not that nothing needs tagging, before the list has arrived', () => {
    const w = mountPanel({ ...empty, summary: { ...SUMMARY, needs_tagging_count: 0 }, loading: true })
    expect(w.find('[data-testid="worklist-loading"]').text()).toBe('Loading…')
    expect(w.find('[data-testid="worklist-empty"]').exists()).toBe(false)
  })

  it('says it does not know when the worklist failed to load', () => {
    const w = mountPanel({ ...empty, summary: { ...SUMMARY, needs_tagging_count: 0 }, loadFailed: true })
    expect(w.find('[data-testid="worklist-empty"]').exists()).toBe(false)
    expect(w.find('[data-testid="worklist-unknown"]').text()).toContain('may be incomplete')
    expect(w.find('[data-testid="worklist-stale"]').exists()).toBe(false)
  })

  it('does not celebrate an empty queue while a rejected decision is on screen', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { detail: 'Sign in to access this resource.' } }))
    const w = mountPanel()
    await w.find('[data-testid="dismiss-conv-tiny"]').trigger('click')
    await flushPromises()
    await w.setProps({ ...empty, summary: { ...SUMMARY, needs_tagging_count: 0 } })

    expect(w.find('[data-testid="worklist-error"]').text()).toContain('Sign in')
    expect(w.find('[data-testid="worklist-empty"]').exists()).toBe(false)
    expect(w.find('[data-testid="worklist-unknown"]').exists()).toBe(false)
    expect(w.find('[data-testid="worklist-stale"]').text()).toContain('may be out of date')
  })

  it('blames the load, not the last action, when BOTH have failed', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { detail: 'nope' } }))
    const w = mountPanel()
    await w.find('[data-testid="dismiss-conv-tiny"]').trigger('click')
    await flushPromises()
    await w.setProps({ ...empty, summary: { ...SUMMARY, needs_tagging_count: 0 }, loadFailed: true })

    expect(w.find('[data-testid="worklist-unknown"]').exists()).toBe(true)
    expect(w.find('[data-testid="worklist-stale"]').exists()).toBe(false)
  })
})

describe('NeedsTaggingPanel — dismissed drawer', () => {
  const dismissed = { sessions: [session('conv-old', '0.02')], unaccounted: [day('day-9', '2026-07-01', '1.50')] }
  const dismissedSummary = SUMMARY

  it('keeps dismissals visible (and honest about the money) without putting them in the queue', async () => {
    const w = mountPanel({ dismissed, summary: dismissedSummary })
    expect(w.find('[data-testid="dismissed-section"]').exists()).toBe(false)
    const toggle = w.find('[data-testid="dismissed-toggle"]')
    expect(toggle.text()).toContain('2 dismissed')
    expect(toggle.text()).toContain('$1.52')

    await toggle.trigger('click')
    expect(w.find('[data-testid="dismissed-section"]').text()).toContain('stays unallocated on your Business Unit')
    expect(w.find('[data-testid="dismissed-conv-old"]').exists()).toBe(true)
    expect(w.find('[data-testid="dismissed-day-day-9"]').text()).toContain('1 Jul · ')
    expect(w.find('[data-testid="dismissed-day-day-9"]').text()).not.toContain('2026-07-01')
  })

  it('restores one item, and all of them', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'restore', total: 1 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel({ dismissed, summary: dismissedSummary })
    await w.find('[data-testid="dismissed-toggle"]').trigger('click')

    await w.find('[data-testid="restore-conv-old"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: { action: 'restore', sessions: ['conv-old'], unaccounted: [] },
    })

    await w.find('[data-testid="restore-all"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: { action: 'restore', sessions: ['conv-old'], unaccounted: ['day-9'] },
    })
  })
})

describe('NeedsTaggingPanel — the queue is shown, not described', () => {
  it('leads with the whole queue, not the month', () => {
    const w = mountPanel()
    expect(w.find('[data-testid="undecided-total"]').text()).toBe('$39.94')
    expect(w.text()).toContain('4 items')
  })

  it('splits this month from the backlog, as figures', () => {
    const w = mountPanel({
      summary: {
        ...SUMMARY,
        untagged_cost_usd: '2.00',
        needs_tagging_count: 1,
        needs_tagging_sessions: 1,
        needs_tagging_days: 0,
      },
    })
    const split = w.find('[data-testid="undecided-split"]').text()
    expect(split).toContain('This month')
    expect(split).toContain('$2.00')
    expect(split).toContain('Earlier months')
    expect(split).toContain('$37.94')
    expect(split).toContain('3')
  })

  it('a total that holds an item with no price is "at least", and so is a selection of it', async () => {
    const unpriced: WorklistM365Session = {
      id: '9a1e0000-0000-4000-8000-000000000031', day: '2026-07-22', tool: 'm365-copilot', credits: '12.0000', cost_usd: '0.0000',
      dollars_incomplete: 'No credit price is set for 2026-07.', first_at: null, last_at: null, assign_url: '/x',
    }
    const w = mountPanel({ m365Sessions: [unpriced] })
    expect(w.get('[data-testid="undecided-total"]').text()).toBe('at least $39.94')
    await w.get('[data-testid="worklist-select-all"]').setValue(true)
    expect(w.get('[data-testid="worklist-action-bar"]').text()).toContain('at least $39.94')
    const floor = mountPanel({ summary: { ...SUMMARY, at_least: true } })
    expect(floor.get('[data-testid="undecided-split"]').text()).toContain('at least $39.94')
    expect(mountPanel().get('[data-testid="undecided-split"]').text()).not.toContain('at least')
    expect(floor.find('[data-testid="undecided-split"] [role="img"]').exists()).toBe(false)
    expect(mountPanel().find('[data-testid="undecided-split"] [role="img"]').exists()).toBe(true)
  })

  it('a session with no price never reads $0.00: the row, a selection of it and the tag dialog say so', async () => {
    const none = { ...session('conv-none', '0.0000'), tool: 'codex', price_incomplete: true as const }
    const part = { ...session('conv-part', '2.4567'), tool: 'codex', price_incomplete: true as const }
    const w = mountPanel({ sessions: [none, part], unaccounted: [] })
    expect(w.get('[data-testid="untagged-conv-none"]').text()).toContain('No price yet')
    expect(w.get('[data-testid="untagged-conv-part"]').text()).toContain('at least $2.45')
    expect(w.get('[data-testid="sessions-subtotal"]').text()).toBe('2 · at least $2.45')
    expect(w.text()).not.toContain('$0.00')
    expect(w.get('[data-testid="dismiss-conv-none"]').attributes('title')).toBe('Dismiss: leave it unallocated on your Business Unit')
    expect(w.find('[data-testid="worklist-select-small"]').exists()).toBe(false)
    await w.get('[data-testid="select-conv-none"]').setValue(true)
    expect(w.get('[data-testid="worklist-action-bar"]').text()).toContain('1 selected · No price yet')
    await w.get('[data-testid="select-conv-part"]').setValue(true)
    expect(w.get('[data-testid="worklist-action-bar"]').text()).toContain('2 selected · at least $2.45')
  })

  it('says nothing about a backlog when the list holds only this month', () => {
    const w = mountPanel()
    expect(w.find('[data-testid="undecided-older"]').exists()).toBe(false)
  })

  it('drops the instruction that the row buttons already carry', () => {
    const w = mountPanel()
    expect(w.text()).not.toContain('Tag to a budget or an activity')
    expect(w.text()).not.toContain('dismissed spend stays unallocated')
  })
})

describe('HomeNeedsTaggingPanel — when and where a session ran (#577)', () => {
  const BNE = 'Australia/Brisbane'
  function inZone(zone: string) {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...real.call(this), timeZone: zone }
    })
  }
  const named: WorklistSession = {
    ...session('conv-named', '18.40'),
    instance_id: '9a1e0000-0000-4000-8000-000000000001',
    device_name: 'Work laptop',
    session_first: '2026-11-09T04:05:00.000Z',
    session_last: '2026-11-09T06:40:00.000Z',
    first_event: '2026-11-09T05:30:00.000Z',
    last_event: '2026-11-09T06:40:00.000Z',
  }
  const overnight: WorklistSession = {
    ...session('conv-night', '13.10'),
    instance_id: '9e8d7c6b-0000-4000-8000-000000000002',
    session_first: '2026-11-06 13:10:00+00',
    session_last: '2026-11-06 14:25:00+00',
    first_event: '2026-11-06 13:10:00+00',
    last_event: '2026-11-06 14:25:00+00',
  }

  it('shows weekday, date, start and end of the WHOLE session in the browser zone, and the device name', async () => {
    inZone(BNE)
    const w = mountPanel({ sessions: [named] })
    await flushPromises()
    expect(w.find('[data-testid="untagged-when-conv-named"]').text()).toBe('Mon 9 Nov, 14:05 to 16:40')
    expect(w.find('[data-testid="untagged-device-conv-named"]').text()).toContain('Work laptop')
    expect(w.find('[data-testid="untagged-conv-named"]').text()).not.toContain('conv-named')
    expect(w.find('[data-testid="untagged-conv-named"] [title="Session conv-named"]').exists()).toBe(true)
  })

  it('a session that crosses midnight shows both dates (from the API\'s Postgres text timestamps); an unnamed device reads as the tool once, then the short id', async () => {
    inZone(BNE)
    const w = mountPanel({ sessions: [overnight] })
    await flushPromises()
    expect(w.find('[data-testid="untagged-when-conv-night"]').text()).toBe('Fri 6 Nov, 23:10 to Sat 7 Nov, 00:25')
    const dev = w.find('[data-testid="untagged-device-conv-night"]').text()
    expect(dev).toContain('unnamed device')
    expect(dev).toContain('9e8d7c6b')
    expect(dev.match(/Claude Code/g)).toHaveLength(1)
  })

  it('a provider-recorded day row reads "24 Jul" (#610): the UTC day, never converted, never a time', async () => {
    inZone(BNE)
    const w = mountPanel({ sessions: [named] })
    await flushPromises()
    const box = w.find('[data-testid="select-day-day-1"]')
    const text = box.element.parentElement!.textContent ?? ''
    expect(text).toContain('24 Jul · ')
    expect(text).not.toContain('2026-07-24')
    expect(text).not.toMatch(/\d{2}:\d{2}/)
    expect(box.attributes('aria-label')).toBe('Select 24 Jul')
  })

  it('a provider-recorded day carries its year while the server clock has not landed (#610)', async () => {
    inZone(BNE)
    stubServerClock(null)
    const w = mountPanel({ sessions: [named] })
    await flushPromises()
    expect(w.find('[data-testid="select-day-day-1"]').attributes('aria-label')).toBe('Select 24 Jul 2026')
  })

  it('a provider-recorded day from an earlier year carries its year (#610)', async () => {
    inZone(BNE)
    stubServerClock('2027-01-03T12:00:00Z')
    const w = mountPanel({ sessions: [named] })
    await flushPromises()
    await w.find('[data-testid="days-earlier-toggle"]').trigger('click')
    const box = w.find('[data-testid="select-day-day-1"]')
    expect(box.element.parentElement!.textContent).toContain('24 Jul 2026 · ')
    expect(box.attributes('aria-label')).toBe('Select 24 Jul 2026')
  })
})

describe('NeedsTaggingPanel: earlier months fold away (#596)', () => {
  const older = (id: string, last: string, cost: string): WorklistSession => ({
    ...session(id, cost),
    session_first: last,
    session_last: last,
  })
  const fixtures = {
    sessions: [
      session('now-1', '1.00'),
      older('old-jun', '2026-06-10T10:00:00.000Z', '2.00'),
      older('old-may', '2026-05-10T10:00:00.000Z', '3.00'),
    ],
    unaccounted: [day('d1', '2026-07-02', '4.00'), day('d2', '2026-06-02', '5.00')],
  }

  it('this month stays open; each group folds its earlier items with count and sum', () => {
    const w = mountPanel(fixtures)
    expect(w.find('[data-testid="untagged-now-1"]').exists()).toBe(true)
    expect(w.find('[data-testid="untagged-old-jun"]').exists()).toBe(false)
    const toggle = w.find('[data-testid="sessions-earlier-toggle"]')
    expect(toggle.text()).toContain('Earlier months · 2 items · $5.00')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(w.find('[data-testid="days-earlier-toggle"]').text()).toContain('Earlier months · 1 item · $5.00')
  })

  it('opening the fold groups by month', async () => {
    const w = mountPanel(fixtures)
    await w.find('[data-testid="sessions-earlier-toggle"]').trigger('click')
    expect(w.find('[data-testid="untagged-old-jun"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="sessions-earlier-month"]').map((m) => m.text())).toEqual(['June 2026', 'May 2026'])
  })

  it('the shortcut builds a selection of exactly the earlier items, and decides nothing', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'dismiss', total: 3 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel(fixtures)
    const shortcut = w.find('[data-testid="worklist-select-earlier"]')
    expect(shortcut.text()).toBe('Select the 3 from earlier months')
    await shortcut.trigger('click')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.find('[data-testid="worklist-action-bar"]').text()).toContain('3 selected')
    expect(w.find('[data-testid="worklist-action-bar"]').text()).toContain('$10.00')
    await w.find('[data-testid="worklist-dismiss-selected"]').trigger('click')
    await flushPromises()
    const body = fetchMock.mock.calls[0]![1].body
    expect(body.sessions.sort()).toEqual(['old-jun', 'old-may'])
    expect(body.unaccounted).toEqual(['d2'])
  })

  it('a session is placed by the UTC month of its last event, whatever zone it was in', () => {
    stubServerClock('2026-07-01T00:30:00Z')
    const w = mountPanel({
      sessions: [older('edge', '2026-06-30T23:59:00.000Z', '1.00')],
      unaccounted: [],
    })
    expect(w.find('[data-testid="sessions-earlier-toggle"]').exists()).toBe(true)
    expect(w.find('[data-testid="untagged-edge"]').exists()).toBe(false)
  })

  it('says "of those shown" when a list is at its read cap', () => {
    const many = Array.from({ length: 100 }, (_, i) => older(`s${i}`, '2026-06-10T10:00:00.000Z', '1.00'))
    const w = mountPanel({ sessions: many, unaccounted: [] })
    expect(w.find('[data-testid="sessions-earlier-toggle"]').text()).toContain('of those shown')
  })

  it('before the clock lands nothing is folded, and no month is guessed', () => {
    stubServerClock(null)
    const w = mountPanel(fixtures)
    expect(w.find('[data-testid="sessions-earlier-toggle"]').exists()).toBe(false)
    expect(w.find('[data-testid="untagged-old-may"]').exists()).toBe(true)
  })
})

describe('NeedsTaggingPanel: what a dismissal kept (issue 676)', () => {
  it('says "N kept: on a budget that has ended" when the server kept some', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ action: 'dismiss', total: 4, kept_on_ended: 2 }))
    const w = mountPanel()
    await w.find('[data-testid="dismiss-conv-tiny"]').trigger('click')
    await flushPromises()
    const kept = w.find('[data-testid="worklist-kept"]')
    expect(kept.attributes('role')).toBe('status')
    expect(kept.text()).toContain('2 kept: on a budget that has ended')
  })

  it('says nothing when everything asked for was done', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ action: 'dismiss', total: 1, kept_on_ended: 0 }))
    const w = mountPanel()
    await w.find('[data-testid="dismiss-conv-tiny"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="worklist-kept"]').exists()).toBe(false)
  })
})

describe('NeedsTaggingPanel: Microsoft 365 Copilot sessions (#709)', () => {
  const M1 = '9a1e0000-0000-4000-8000-000000000001'
  const M2 = '9a1e0000-0000-4000-8000-000000000002'
  const m365 = (id: string, d: string, credits: string, cost: string, at: string | null): WorklistM365Session => ({
    id,
    day: d,
    tool: 'm365-copilot',
    credits,
    cost_usd: cost,
    first_at: at,
    last_at: at,
    assign_url: `/api/v1/me/m365/sessions/${id}/assign`,
  })
  const MS = [m365(M1, '2026-07-24', '1200.0000', '12.0000', '2026-07-24T09:00:00.000Z'), m365(M2, '2026-07-23', '150.0000', '1.5000', null)]

  it('without them the card is what it was', () => {
    const w = mountPanel()
    expect(w.find('[data-testid="m365-sessions-section"]').exists()).toBe(false)
  })

  it('lists them with credits, dollars and a day when Microsoft gave no time', () => {
    const w = mountPanel({ m365Sessions: MS })
    expect(w.find('[data-testid="m365-subtotal"]').text()).toContain('$13.50')
    expect(w.find(`[data-testid="m365-untagged-${M1}"]`).text()).toContain('1,200 credits')
    expect(w.find(`[data-testid="m365-when-${M2}"]`).text()).toContain('time not reported')
    expect(w.find('[data-testid="undecided-total"]').text()).toContain('$53.44')
  })

  it('one selection spans them: dismiss and bulk tag name them as m365_sessions', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'dismiss', total: 6 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel({ m365Sessions: MS })
    await w.find('[data-testid="worklist-select-all"]').setValue(true)
    await w.find('[data-testid="worklist-tag-selected"]').trigger('click')
    expect(w.emitted('tagBulk')?.[0]?.[0]).toMatchObject({ m365_sessions: [M1, M2], count: 6 })
    await w.find('[data-testid="worklist-dismiss-selected"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: { action: 'dismiss', sessions: ['conv-big', 'conv-tiny'], unaccounted: ['day-1', 'day-2'], m365_sessions: [M1, M2] },
    })
  })

  it('tags one through the page, and restores a dismissed one', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'restore', total: 1 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountPanel({ m365Sessions: [MS[0]], dismissed: { sessions: [], unaccounted: [], m365_sessions: [MS[1]] } })
    await w.find(`[data-testid="m365-tag-${M1}"]`).trigger('click')
    expect(w.emitted('tagM365')?.[0]?.[0]).toMatchObject({ id: M1 })
    await w.find('[data-testid="dismissed-toggle"]').trigger('click')
    await w.find(`[data-testid="restore-m365-${M2}"]`).trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: { action: 'restore', sessions: [], unaccounted: [], m365_sessions: [M2] },
    })
  })

  it('a session of a month with no credit price reads "No price yet", never $0.00, and is not small (D11)', async () => {
    const unpriced = { ...m365(M1, '2026-07-24', '5.0000', '0.0000', null), dollars_incomplete: 'dollars incomplete: no credit price for 2026-07' }
    const w = mountPanel({ m365Sessions: [unpriced] })
    const row = w.find(`[data-testid="m365-untagged-${M1}"]`)
    expect(row.text()).toContain('No price yet')
    expect(row.text()).not.toContain('$0.00')
    await w.find('[data-testid="worklist-select-small"]').trigger('click')
    expect(w.find(`[data-testid="select-m365-${M1}"]`).element).toHaveProperty('checked', false)
  })
})
