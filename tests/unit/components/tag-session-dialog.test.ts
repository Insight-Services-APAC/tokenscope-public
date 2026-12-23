// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import TagSessionDialog, { type TagTarget } from '../../../app/components/home/TagSessionDialog.vue'
import {
  ASSIGNED_TAG_FAILED_NOTE,
  ASSIGNED_TAG_GROUP_LABEL,
  ASSIGNED_TAG_NOTE,
  ASSIGNED_TAG_NOTE_BULK,
  OWN_NO_PROJECT_LABEL,
  OWN_NO_PROJECT_NOTE,
} from '../../../shared/reports/vocabulary'

const NOT_ON_A_PROJECT = '__not_on_a_project'

const PROJECTS = [{ id: 'p-1', code: 'ACME-1', display_name: 'Acme', type: 'billable' }]
const ACTIVITY_TYPES = [{ label: 'Research', is_mine: true }]

const global = {
  stubs: {
    UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
    UsageModelBadge: { props: ['byModel'], template: '<span />' },
    Icon: { props: ['name'], template: '<i />' },
  },
}

const sessionTarget: TagTarget = {
  session_id: 'conv-1',
  instance_id: 'inst-1',
  tool: 'claude-code',
  cost_usd: '0.42',
  tokens: 1000,
  last_event: '2026-07-20T10:00:00.000Z',
  project_id: null,
  activity: null,
}

const bulkTarget: TagTarget = {
  session_id: '',
  instance_id: null,
  tool: 'claude-code',
  cost_usd: 39.94,
  tokens: 0,
  last_event: '',
  project_id: null,
  activity: null,
  subject_kind: 'bulk',
  bulk: { sessions: ['conv-1', 'conv-2'], unaccounted: ['day-1'] },
}

const mountDialog = (target: TagTarget) =>
  mount(TagSessionDialog, { props: { target, projects: PROJECTS, activityTypes: ACTIVITY_TYPES }, global })

async function openDialog(target: TagTarget) {
  const w = mount(TagSessionDialog, {
    props: { target: null, projects: PROJECTS, activityTypes: ACTIVITY_TYPES },
    global,
  })
  await w.setProps({ target })
  await flushPromises()
  return w
}

type CoverageReply = { status: number } | { assignments: unknown[] }
let coverageReply: CoverageReply = { status: 404 }

beforeEach(() => {
  vi.restoreAllMocks()
  coverageReply = { status: 404 }
  vi.stubGlobal('useLazyFetch', () =>
    'assignments' in coverageReply
      ? { data: ref(coverageReply), error: ref(null), status: ref('success'), refresh: async () => {} }
      : { data: ref(null), error: ref({ statusCode: coverageReply.status }), status: ref('error'), refresh: async () => {} },
  )
})

describe('TagSessionDialog — single item', () => {
  it('spend names its unit: "$… · … tokens" (#591)', () => {
    const w = mountDialog(sessionTarget)
    expect(w.get('[data-testid="tag-session-spend"]').text()).toMatch(/ · .+ tokens$/)
  })

  it('saves a session through the per-session assign endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountDialog(sessionTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/sessions/conv-1/assign', {
      method: 'POST',
      body: { project_id: 'p-1', activity: null },
    })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('still allows the clear-everything correction on a single item', async () => {
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog({ ...sessionTarget, project_id: 'p-1', activity: 'Research' })
    await w.find('[data-testid="tag-project"]').setValue(NOT_ON_A_PROJECT)
    await w.find('[data-testid="tag-activity"]').setValue('')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/sessions/conv-1/assign', {
      method: 'POST',
      body: { project_id: null, activity: null },
    })
  })
})

describe('TagSessionDialog — the budget is sent only when the person changed it', () => {
  it('adding only an activity leaves the budget axis out of the request', async () => {
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    await w.find('[data-testid="tag-activity"]').setValue('Research')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/sessions/conv-1/assign', {
      method: 'POST',
      body: { activity: 'Research' },
    })
  })

  it('re-labelling a session on a budget keeps the budget out of the request too', async () => {
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog({ ...sessionTarget, project_id: 'p-1', activity: 'Research' })
    expect((w.find('[data-testid="tag-project"]').element as HTMLSelectElement).value).toBe('p-1')
    await w.find('[data-testid="tag-activity"]').setValue('Review')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual({ activity: 'Review' })
  })

  it('choosing "Not on a project" on a session that had a budget sends null: an answer, not a default', async () => {
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog({ ...sessionTarget, project_id: 'p-1', activity: 'Research' })
    await w.find('[data-testid="tag-project"]').setValue(NOT_ON_A_PROJECT)
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual({ project_id: null, activity: 'Research' })
  })
})

describe('TagSessionDialog: the explicit "Not on a project" choice', () => {
  it('offers it by name, and says it is the person\'s own answer once chosen', async () => {
    const w = await openDialog(sessionTarget)
    const option = w.find('[data-testid="tag-project-none"]')
    expect(option.text()).toBe(OWN_NO_PROJECT_LABEL)
    expect(w.text()).not.toContain('No budget (unallocated)')
    await w.find('[data-testid="tag-project"]').setValue(NOT_ON_A_PROJECT)
    expect(w.find('[data-testid="tag-budget-note"]').text()).toBe(OWN_NO_PROJECT_NOTE)
  })

  it('an untagged session sends the answer when it is chosen', async () => {
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    await w.find('[data-testid="tag-project"]').setValue(NOT_ON_A_PROJECT)
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual({ project_id: null, activity: null })
  })

  it('opens on the answer for a row already answered, and saving it unchanged sends no budget axis', async () => {
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog({ ...sessionTarget, no_project: true })
    expect(w.find<HTMLSelectElement>('[data-testid="tag-project"]').element.value).toBe(NOT_ON_A_PROJECT)
    await w.find('[data-testid="tag-activity"]').setValue('Research')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual({ activity: 'Research' })
  })

  it('a session with a budget has no empty option: only budgets and "Not on a project"', async () => {
    const w = await openDialog({ ...sessionTarget, project_id: 'p-1' })
    const values = w.findAll('[data-testid="tag-project"] option').map((o) => o.attributes('value'))
    expect(values).not.toContain('')
    expect(values).toContain(NOT_ON_A_PROJECT)
  })

  it('choosing a budget says the tag is the person\'s own and what it overrides', async () => {
    const w = await openDialog(sessionTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    expect(w.find('[data-testid="tag-budget-note"]').text()).toBe(
      'Your own tag. It overrides your default project and any assignment.',
    )
  })

  it('bulk has no "Not on a project": Dismiss is that answer for several items', () => {
    const w = mountDialog(bulkTarget)
    expect(w.find('[data-testid="tag-project-none"]').exists()).toBe(false)
    expect(w.find('[data-testid="tag-budget-note"]').text()).toContain('use Dismiss in the list')
  })
})

describe('TagSessionDialog: what a save kept, and why one was refused (issue 676)', () => {
  it('a bulk save hands the page "N kept: on a budget that has ended"', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ kept_on_ended: 3 }))
    const w = mountDialog(bulkTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()
    expect(w.emitted('saved')?.[0]).toEqual([{ note: '3 kept: on a budget that has ended' }])
  })

  it('a save that kept nothing hands the page no note', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ kept_on_ended: 0 }))
    const w = mountDialog(bulkTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()
    expect(w.emitted('saved')?.[0]).toEqual([{ note: null }])
  })

  it('a single session names the days kept and the ended budget', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ kept_on_ended: { project_code: 'Q3-BRIEF', days: 2 } }))
    const w = await openDialog(sessionTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()
    expect(w.emitted('saved')?.[0]).toEqual([{ note: '2 days kept: on a budget that has ended (Q3-BRIEF)' }])
  })

  it('the not-covered refusal says why, which days, and that nothing changed', async () => {
    vi.stubGlobal(
      '$fetch',
      vi.fn().mockRejectedValue({
        data: {
          data: {
            type: 'https://tokenscope.example/errors/not-covered',
            detail: 'server words',
            uncovered: [
              { tool: 'claude-code', day: '2026-11-03' },
              { tool: 'claude-code', day: '2026-11-04' },
            ],
            uncovered_count: 7,
          },
        },
      }),
    )
    const w = await openDialog(sessionTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()
    const text = w.find('[data-testid="tag-error"]').text()
    expect(text).toContain('You are not a member of this budget.')
    expect(text).toContain('This session has usage outside them.')
    expect(text).toContain('Not covered: 3 Nov (Claude Code), 4 Nov (Claude Code) and 5 more.')
    expect(text).toContain('Nothing was changed.')
    expect(w.emitted('saved')).toBeUndefined()
  })
})

describe('TagSessionDialog: budgets an assignment offers a non-member (issue 676)', () => {
  const TAG_PROJECTS = '/api/v1/me/tag-projects'
  const ASSIGNED = [{ id: 'p-9', code: 'Q3-BRIEF', display_name: 'Q3 Results Briefing', type: 'internal' }]
  const dayTarget: TagTarget = {
    ...sessionTarget,
    session_id: '9a1e0000-0000-4000-8000-0000000000d1',
    last_event: '2026-07-20',
    assign_url: '/api/v1/me/unaccounted/9a1e0000-0000-4000-8000-0000000000d1/assign',
    subject_kind: 'day',
  }
  const fetchWith = (assigned: unknown) =>
    vi.fn().mockImplementation((url: string) =>
      url === TAG_PROJECTS
        ? assigned instanceof Error
          ? Promise.reject(assigned)
          : Promise.resolve({ projects: assigned })
        : Promise.resolve({}),
    )
  const pickerCalls = (m: ReturnType<typeof vi.fn>) => m.mock.calls.filter((c) => c[0] === TAG_PROJECTS)
  const groupLabels = (w: Awaited<ReturnType<typeof openDialog>>) =>
    w.findAll('[data-testid="tag-project"] optgroup').map((g) => g.attributes('label'))

  it('preview off (the coverage read answers 404): nothing is asked and nothing is added', async () => {
    const fetchMock = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(false)
    expect(w.find('[data-testid="tag-assigned-failed"]').exists()).toBe(false)
    expect(groupLabels(w)).toEqual(['Billable'])
  })

  it('preview on, no assignment covers the person: nothing is asked either', async () => {
    coverageReply = { assignments: [] }
    const fetchMock = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(false)
  })

  it('a session: asks for that session and offers the answer in its own group, after the memberships', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    const fetchMock = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    expect(pickerCalls(fetchMock)).toEqual([[TAG_PROJECTS, { query: { session: 'conv-1' } }]])
    expect(groupLabels(w)).toEqual(['Billable', ASSIGNED_TAG_GROUP_LABEL])
    const offered = w.findAll('[data-testid="tag-project-assigned"] option')
    expect(offered.map((o) => [o.attributes('value'), o.text()])).toEqual([['p-9', 'Q3-BRIEF: Q3 Results Briefing']])
    expect(w.findAll('optgroup[label="Billable"] option').map((o) => o.attributes('value'))).toEqual(['p-1'])
  })

  it('a provider-recorded day: asks by the day record, not as a session', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    const fetchMock = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', fetchMock)
    await openDialog(dayTarget)
    expect(pickerCalls(fetchMock)).toEqual([[TAG_PROJECTS, { query: { day: dayTarget.session_id } }]])
  })

  it('several items: asks with no item, and the note says a save is all or nothing', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    const fetchMock = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(bulkTarget)
    expect(pickerCalls(fetchMock)).toEqual([[TAG_PROJECTS, { query: {} }]])
    await w.find('[data-testid="tag-project"]').setValue('p-9')
    expect(w.find('[data-testid="tag-budget-note"]').text()).toBe(ASSIGNED_TAG_NOTE_BULK)
  })

  it('choosing one says why it is offered, and saves like any other budget', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    const fetchMock = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-9')
    expect(w.find('[data-testid="tag-budget-note"]').text()).toBe(ASSIGNED_TAG_NOTE)
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/sessions/conv-1/assign', {
      method: 'POST',
      body: { project_id: 'p-9', activity: null },
    })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('a membership budget keeps its own note', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    vi.stubGlobal('$fetch', fetchWith(ASSIGNED))
    const w = await openDialog(sessionTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    expect(w.find('[data-testid="tag-budget-note"]').text()).toBe(
      'Your own tag. It overrides your default project and any assignment.',
    )
  })

  it('nothing covers this item: no empty group', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    vi.stubGlobal('$fetch', fetchWith([]))
    const w = await openDialog(sessionTarget)
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(false)
    expect(w.find('[data-testid="tag-assigned-failed"]').exists()).toBe(false)
  })

  it('the next item gets its own answer: the last one is not carried over', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    const fetchMock = vi
      .fn()
      .mockImplementation((_url: string, opts: { query?: { session?: string } }) =>
        Promise.resolve({ projects: opts?.query?.session === 'conv-1' ? ASSIGNED : [] }),
      )
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(true)
    await w.setProps({ target: { ...sessionTarget, session_id: 'conv-2' } })
    await flushPromises()
    expect(pickerCalls(fetchMock).map((c) => c[1])).toEqual([{ query: { session: 'conv-1' } }, { query: { session: 'conv-2' } }])
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(false)
  })

  it('an answer that arrives after the dialog moved on is dropped', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    let answerFirst: (v: unknown) => void = () => {}
    const fetchMock = vi.fn().mockImplementation((_url: string, opts: { query?: { session?: string } }) =>
      opts?.query?.session === 'conv-1'
        ? new Promise((resolve) => {
            answerFirst = resolve
          })
        : Promise.resolve({ projects: [] }),
    )
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    await w.setProps({ target: { ...sessionTarget, session_id: 'conv-2' } })
    await flushPromises()
    answerFirst({ projects: ASSIGNED })
    await flushPromises()
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(false)
  })

  it('the read fails: the memberships still work, a line says so, and Try again asks once more', async () => {
    coverageReply = { assignments: [{ id: 'a-1' }] }
    const failing = fetchWith(new Error('boom'))
    vi.stubGlobal('$fetch', failing)
    const w = await openDialog(sessionTarget)
    expect(w.find('[data-testid="tag-assigned-failed"]').text()).toContain(ASSIGNED_TAG_FAILED_NOTE)
    expect(w.findAll('optgroup[label="Billable"] option').map((o) => o.attributes('value'))).toEqual(['p-1'])

    const working = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', working)
    await w.find('[data-testid="tag-assigned-retry"]').trigger('click')
    await flushPromises()
    expect(pickerCalls(working)).toHaveLength(1)
    expect(w.find('[data-testid="tag-assigned-failed"]').exists()).toBe(false)
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(true)
  })

  it('the coverage read itself failed: the budgets are asked for anyway, so a working answer is not hidden', async () => {
    coverageReply = { status: 500 }
    const fetchMock = fetchWith(ASSIGNED)
    vi.stubGlobal('$fetch', fetchMock)
    const w = await openDialog(sessionTarget)
    expect(pickerCalls(fetchMock)).toHaveLength(1)
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(true)
    expect(w.find('[data-testid="tag-assigned-failed"]').exists()).toBe(false)
  })

  it('the coverage read failed and the budgets answer 404 (the preview is off): nothing is offered and nothing is said', async () => {
    coverageReply = { status: 500 }
    vi.stubGlobal('$fetch', fetchWith(Object.assign(new Error('not found'), { statusCode: 404 })))
    const w = await openDialog(sessionTarget)
    expect(w.find('[data-testid="tag-project-assigned"]').exists()).toBe(false)
    expect(w.find('[data-testid="tag-assigned-failed"]').exists()).toBe(false)
  })

  it('the coverage read failed and so do the budgets: the line with Try again', async () => {
    coverageReply = { status: 500 }
    vi.stubGlobal('$fetch', fetchWith(new Error('boom')))
    const w = await openDialog(sessionTarget)
    expect(w.find('[data-testid="tag-assigned-failed"]').text()).toContain(ASSIGNED_TAG_FAILED_NOTE)
  })

  it('the words name no role and use no long dash', () => {
    for (const s of [ASSIGNED_TAG_GROUP_LABEL, ASSIGNED_TAG_NOTE, ASSIGNED_TAG_NOTE_BULK, ASSIGNED_TAG_FAILED_NOTE]) {
      expect(s).not.toMatch(/platform admin/i)
      expect(s).not.toContain('—')
    }
  })
})

describe('TagSessionDialog — bulk', () => {
  it('names both item kinds in the subject', () => {
    const w = mountDialog(bulkTarget)
    expect(w.text()).toContain('3 items')
    expect(w.find('[data-testid="tag-bulk-items"]').text()).toBe('2 sessions · 1 provider-recorded day')
    expect(w.text()).toContain('$39.94')
  })

  it('a selection or a session with no price never reads $0.00', () => {
    expect(mountDialog({ ...bulkTarget, price_incomplete: true }).text()).toContain('at least $39.94')
    const w = mountDialog({ ...sessionTarget, cost_usd: '0.0000', price_incomplete: true })
    expect(w.get('[data-testid="tag-session-spend"]').text()).toContain('No price yet')
    expect(w.text()).not.toContain('$0.00')
  })

  it('refuses to save with both axes empty', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountDialog(bulkTarget)
    const submit = w.find('[data-testid="tag-submit"]')
    expect(submit.attributes('disabled')).toBeDefined()
    await submit.trigger('click')
    await flushPromises()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('posts one bulk tag for the whole selection', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ action: 'tag', total: 3 })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mountDialog(bulkTarget)
    await w.find('[data-testid="tag-activity"]').setValue('Research')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: {
        action: 'tag',
        sessions: ['conv-1', 'conv-2'],
        unaccounted: ['day-1'],
        activity: 'Research',
      },
    })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('surfaces a rejected bulk save instead of closing', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { detail: 'Not a member of this budget' } }))
    const w = mountDialog(bulkTarget)
    await w.find('[data-testid="tag-project"]').setValue('p-1')
    await w.find('[data-testid="tag-submit"]').trigger('click')
    await flushPromises()

    expect(w.find('[data-testid="tag-error"]').text()).toContain('Not a member')
    expect(w.emitted('saved')).toBeUndefined()
  })
})

describe('TagSessionDialog — when and where (#577)', () => {
  function inZone(zone: string) {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...real.call(this), timeZone: zone }
    })
  }

  it('shows the span, its length and the device name', async () => {
    inZone('Australia/Brisbane')
    const w = mountDialog({
      ...sessionTarget,
      instance_id: '9a1e0000-0000-4000-8000-000000000001',
      device_name: 'Work laptop',
      first_event: '2026-11-09T04:05:00.000Z',
      last_event: '2026-11-09T06:40:00.000Z',
    })
    await flushPromises()
    expect(w.find('[data-testid="tag-session-when"]').text()).toBe('Mon 9 Nov, 14:05 to 16:40 · 2 h 35 min')
    expect(w.find('[data-testid="tag-session-device"]').text()).toBe('Work laptop')
    expect(w.text()).toContain('conv-1')
  })

  it('an unnamed device reads as tool and short id, never blank', async () => {
    const w = mountDialog({ ...sessionTarget, instance_id: '9e8d7c6b-0000-4000-8000-000000000002' })
    await flushPromises()
    expect(w.find('[data-testid="tag-session-device"]').text()).toBe('Claude Code · 9e8d7c6b')
  })

  it('without a start time it says how long ago it last ran instead of inventing a span', async () => {
    const w = mountDialog(sessionTarget)
    await flushPromises()
    expect(w.find('[data-testid="tag-session-when"]').text()).toContain('last activity')
  })

  it('bulk mode is unchanged: no When or Device rows', async () => {
    const w = mountDialog(bulkTarget)
    await flushPromises()
    expect(w.find('[data-testid="tag-bulk-items"]').exists()).toBe(true)
    expect(w.find('[data-testid="tag-session-when"]').exists()).toBe(false)
    expect(w.find('[data-testid="tag-session-device"]').exists()).toBe(false)
  })
})
