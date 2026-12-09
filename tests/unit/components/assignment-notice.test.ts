// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import AssignmentNotice from '../../../app/components/me/AssignmentNotice.vue'
import {
  OWN_TAG_WINS,
  choicesForTool,
  coverageNotes,
  coverageSentence,
  defaultEndedNote,
  draftProblem,
  draftShares,
  leaveConsequences,
  type MyCoverageItem,
  type MyDefault,
  type MyDefaultChoice,
} from '../../../app/components/me/assignment-notice-copy'

const COVERAGE = '/api/v1/me/assignments'
const DEFAULT = '/api/v1/me/default-project'
const A1 = '9a1e0000-0000-4000-8000-0000000000a1'
const P1 = '9a1e0000-0000-4000-8000-0000000000b1'
const P2 = '9a1e0000-0000-4000-8000-0000000000b2'

const share = (projectId: string, projectName: string, pct = 100, projectEnded = false) => ({ projectId, projectName, pct, projectEnded })

const assignment = (over: Partial<MyCoverageItem> = {}): MyCoverageItem => ({
  id: A1,
  shares: [share(P1, 'Q3 Results Briefing')],
  by: 'Mere Tane',
  byActive: true,
  fromDay: '2026-09-01',
  toDay: '2026-10-31',
  viaUnit: null,
  tools: null,
  ...over,
})

const CHOICES: MyDefaultChoice[] = [
  { projectId: P1, projectName: 'Q3 Results Briefing', tools: null },
  { projectId: P2, projectName: 'Finance operations', tools: ['claude-code'] },
]

type Reply = { status: number } | { body: unknown }
let replies: Record<string, Reply> = {}
let refreshes: Record<string, number> = {}

beforeEach(() => {
  replies = {}
  refreshes = {}
  vi.stubGlobal('useLazyFetch', (url: string) => {
    const r = replies[url] ?? { status: 404 }
    const refresh = async () => {
      refreshes[url] = (refreshes[url] ?? 0) + 1
    }
    return 'body' in r
      ? { data: ref(r.body), error: ref(null), status: ref('success'), refresh }
      : { data: ref(null), error: ref({ statusCode: r.status }), status: ref('error'), refresh }
  })
})
afterEach(() => vi.unstubAllGlobals())

const global = { stubs: { UiButton: { template: '<button v-bind="$attrs"><slot /></button>' } } }
async function mountNotice(props: { withDefault?: boolean } = {}) {
  const w = mount(AssignmentNotice, { props, global })
  await flushPromises()
  return w
}

describe('the words of the notice', () => {
  it('one assignment, one project, a closed period', () => {
    expect(coverageSentence(assignment())).toBe('Mere Tane put your AI usage on Q3 Results Briefing from 1 Sep to 31 Oct 2026.')
    expect(OWN_TAG_WINS).toBe('Anything you tag yourself goes where you put it.')
  })

  it('a split names each project with its percentage', () => {
    const a = assignment({ shares: [share(P1, 'Q3 Results Briefing', 60), share(P2, 'Finance operations', 40)] })
    expect(coverageSentence(a)).toContain('on Q3 Results Briefing 60%, Finance operations 40% from')
  })

  it('an open end says so', () => {
    expect(coverageSentence(assignment({ toDay: null }))).toBe('Mere Tane put your AI usage on Q3 Results Briefing from 1 Sep 2026, no end date.')
  })

  it('chosen tools are named instead of "AI usage"', () => {
    expect(coverageSentence(assignment({ tools: ['claude-code'] }))).toContain('put your Claude Code usage on')
  })

  it('says how the person came in, that a project has ended, and that the assigner has left', () => {
    expect(coverageNotes(assignment())).toEqual([])
    expect(coverageNotes(assignment({ viaUnit: 'Finance' }))).toEqual(['You are covered as a member of Finance.'])
    expect(coverageNotes(assignment({ shares: [share(P1, 'Q3 Results Briefing', 100, true)] }))[0]).toBe(
      'Q3 Results Briefing has ended. Usage up to the end stays counted there; later usage is not broken down.',
    )
    const partly = coverageNotes(assignment({ shares: [share(P1, 'Q3 Results Briefing', 60, true), share(P2, 'Finance operations', 40)] }))
    expect(partly[0]).toContain('that part of later usage is not broken down')
    expect(coverageNotes(assignment({ byActive: false }))).toEqual([
      'Mere Tane is no longer active in TokenScope. Ask an admin if this needs changing.',
    ])
  })

  it('says what leaving does before it is done, with the oldest day that can change', () => {
    const lines = leaveConsequences(assignment(), '2026-08-01')
    expect(lines[0]).toContain('takes all your usage off this assignment (Q3 Results Briefing)')
    expect(lines.join(' ')).toContain('usage on a budget that has ended')
    expect(lines.join(' ')).toContain('days before 1 Aug 2026, which are too old to change')
    expect(lines.at(-1)).toBe('You cannot undo this from here. To be added back, ask Mere Tane about a new assignment that names you.')
    expect(leaveConsequences(assignment({ byActive: false }), null).at(-1)).toBe(
      'You cannot undo this from here. To be added back, ask an admin about a new assignment that names you.',
    )
  })

  it('a default on an ended project says it places nothing now', () => {
    const d: MyDefault = { tool: '*', fromDay: '2026-11-03', shares: [share(P1, 'Q3 Results Briefing', 100, true)] }
    expect(defaultEndedNote(d)).toBe('Q3 Results Briefing has ended, so this default places nothing now. Choose another project.')
    expect(defaultEndedNote({ ...d, shares: [share(P1, 'Q3 Results Briefing')] })).toBeNull()
  })

  it('offers a tool only the projects the person may use for it', () => {
    expect(choicesForTool(CHOICES, '*').map((c) => c.projectId)).toEqual([P1, P2])
    expect(choicesForTool(CHOICES, 'claude-code').map((c) => c.projectId)).toEqual([P1, P2])
    expect(choicesForTool(CHOICES, 'copilot-cli').map((c) => c.projectId)).toEqual([P1])
  })

  it('checks a draft the way the server will', () => {
    expect(draftProblem([{ projectId: '', pct: 100 }])).toBe('Choose a project.')
    expect(draftProblem([{ projectId: P1, pct: 100 }])).toBeNull()
    expect(draftProblem([{ projectId: P1, pct: 50 }, { projectId: P1, pct: 50 }])).toBe('Each project may appear once.')
    expect(draftProblem([{ projectId: P1, pct: 60 }, { projectId: P2, pct: 30 }])).toBe('The percentages add to 90; they must add to 100.')
    expect(draftProblem([{ projectId: P1, pct: 60.5 }, { projectId: P2, pct: 39.5 }])).toContain('whole percentage')
    expect(draftProblem([{ projectId: P1, pct: 60 }, { projectId: P2, pct: 40 }])).toBeNull()
    expect(draftShares([{ projectId: P1, pct: 37 }])).toEqual([{ projectId: P1, pct: 100 }])
  })
})

describe('AssignmentNotice with the preview off', () => {
  for (const status of [404, 403]) {
    it(`renders nothing on ${status}`, async () => {
      replies[COVERAGE] = { status }
      replies[DEFAULT] = { status }
      const w = await mountNotice({ withDefault: true })
      expect(w.element.nodeType).toBe(Node.COMMENT_NODE)
      expect(w.text()).toBe('')
    })
  }
})

describe('AssignmentNotice on Home (the notice only)', () => {
  it('renders nothing when no assignment covers the person', async () => {
    replies[COVERAGE] = { body: { assignments: [], earliestDay: '2026-08-01' } }
    const w = await mountNotice()
    expect(w.find('[data-testid="assignment-notice"]').exists()).toBe(false)
  })

  it('never shows the default project there', async () => {
    replies[COVERAGE] = { body: { assignments: [assignment()], earliestDay: '2026-08-01' } }
    replies[DEFAULT] = { body: { defaults: [], choices: CHOICES } }
    const w = await mountNotice()
    expect(w.find('[data-testid="default-project"]').exists()).toBe(false)
  })

  it('one line per assignment, then the person\'s own tag wins', async () => {
    const second = assignment({ id: '9a1e0000-0000-4000-8000-0000000000a2', by: 'Aroha Ngata', viaUnit: 'Finance', toDay: null })
    replies[COVERAGE] = { body: { assignments: [assignment(), second], earliestDay: '2026-08-01' } }
    const w = await mountNotice()
    const items = w.findAll('[data-testid^="assignment-notice-item-"]')
    expect(items).toHaveLength(2)
    expect(items[0]!.text()).toContain('Mere Tane put your AI usage on Q3 Results Briefing from 1 Sep to 31 Oct 2026.')
    expect(items[1]!.text()).toContain('Aroha Ngata put your AI usage on Q3 Results Briefing from 1 Sep 2026, no end date.')
    expect(items[1]!.text()).toContain('You are covered as a member of Finance.')
    expect(w.find('[data-testid="assignment-notice-own"]').text()).toBe(OWN_TAG_WINS)
  })

  it('a failed read says so with a retry, never an empty notice', async () => {
    replies[COVERAGE] = { status: 500 }
    const w = await mountNotice()
    expect(w.find('[data-testid="assignment-notice-error"]').text()).toContain("Couldn't load the assignments that cover you")
    await w.find('[data-testid="assignment-notice-error-retry"]').trigger('click')
    expect(refreshes[COVERAGE]).toBe(1)
  })
})

describe('AssignmentNotice: leaving an assignment', () => {
  beforeEach(() => {
    replies[COVERAGE] = { body: { assignments: [assignment()], earliestDay: '2026-08-01' } }
  })

  it('asks first, saying what leaving does; Cancel does nothing', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('$fetch', fetchMock)
    const w = await mountNotice()
    expect(w.find('[data-testid="assignment-leave-dialog"]').exists()).toBe(false)
    await w.find(`[data-testid="assignment-leave-${A1}"]`).trigger('click')
    const body = w.find('[data-testid="assignment-leave-body"]').text()
    expect(body).toContain('Leaving takes all your usage off this assignment')
    expect(body).toContain('days before 1 Aug 2026')
    await w.find('[data-testid="assignment-leave-cancel"]').trigger('click')
    expect(w.find('[data-testid="assignment-leave-dialog"]').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('on confirm it posts the leave, re-reads and tells the page', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: A1, left: true })
    vi.stubGlobal('$fetch', fetchMock)
    const w = await mountNotice()
    await w.find(`[data-testid="assignment-leave-${A1}"]`).trigger('click')
    await w.find('[data-testid="assignment-leave-confirm"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/assignments/${A1}/leave`, { method: 'POST' })
    expect(refreshes[COVERAGE]).toBe(1)
    expect(w.emitted('changed')).toHaveLength(1)
    const said = w.find('[data-testid="assignment-notice-message"]')
    expect(said.attributes('role')).toBe('status')
    expect(said.text()).toContain('Your usage no longer counts through it, except usage on a budget that has ended and days too old to change.')
  })

  it('a refusal is shown as an alert and nothing is claimed', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { data: { detail: 'That assignment does not cover you.' } } }))
    const w = await mountNotice()
    await w.find(`[data-testid="assignment-leave-${A1}"]`).trigger('click')
    await w.find('[data-testid="assignment-leave-confirm"]').trigger('click')
    await flushPromises()
    const failure = w.find('[data-testid="assignment-notice-failure"]')
    expect(failure.attributes('role')).toBe('alert')
    expect(failure.text()).toBe('You have not left the assignment. That assignment does not cover you.')
    expect(w.emitted('changed')).toBeUndefined()
    expect(w.find('[data-testid="assignment-notice-message"]').exists()).toBe(false)
  })
})

describe('AssignmentNotice on My usage: the default project', () => {
  const none = { assignments: [], earliestDay: '2026-08-01' }

  it('none yet: says what happens to untagged usage and offers to set one', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = { body: { defaults: [], choices: CHOICES } }
    const w = await mountNotice({ withDefault: true })
    const lead = w.find('[data-testid="assignment-notice-none"]').text()
    expect(lead).toContain('Where your untagged usage goes')
    expect(lead).toContain("Usage you tag yourself, or that a repository's project file places, goes to that project. The rest is not broken down by project, because you have no default project and nobody has assigned you to one.")
    expect(w.text()).not.toContain('No assignment covers your usage')
    expect(w.find('[data-testid="default-project-none"]').exists()).toBe(false)
    expect(w.find('[data-testid="default-project-set"]').exists()).toBe(true)
    expect(w.find('[data-testid="default-project-rule"]').text()).toContain('never to earlier days')
  })

  it('with a default and no assignment: no untagged lead, the default says where usage goes', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = { body: { defaults: [{ tool: '*', fromDay: '2026-11-03', shares: [share(P1, 'Q3 Results Briefing', 100)] }], choices: CHOICES } }
    const w = await mountNotice({ withDefault: true })
    expect(w.find('[data-testid="assignment-notice-none"]').exists()).toBe(false)
    expect(w.text()).not.toContain('No assignment covers your usage')
    expect(w.find('[data-testid="default-project-list"]').exists()).toBe(true)
  })

  it('nothing to choose: says why and offers no button', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = { body: { defaults: [], choices: [] } }
    const w = await mountNotice({ withDefault: true })
    expect(w.find('[data-testid="default-project-no-choices"]').exists()).toBe(true)
    expect(w.find('[data-testid="default-project-set"]').exists()).toBe(false)
  })

  it('set, split, per tool and ended are each said', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = {
      body: {
        defaults: [
          { tool: '*', fromDay: '2026-11-03', shares: [share(P1, 'Q3 Results Briefing', 60), share(P2, 'Finance operations', 40)] },
          { tool: 'claude-code', fromDay: '2026-11-10', shares: [share(P2, 'Finance operations', 100, true)] },
        ],
        choices: CHOICES,
      },
    }
    const w = await mountNotice({ withDefault: true })
    expect(w.find('[data-testid="default-project-item-*"]').text()).toContain('All tools: Q3 Results Briefing 60%, Finance operations 40%, since 3 Nov 2026')
    expect(w.find('[data-testid="default-project-item-claude-code"]').text()).toContain('Claude Code: Finance operations, since 10 Nov 2026')
    expect(w.find('[data-testid="default-project-ended-claude-code"]').text()).toContain('has ended')
    expect(w.find('[data-testid="default-project-set"]').exists()).toBe(false)
  })

  it('saves one project for all tools, from the editor', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = { body: { defaults: [], choices: CHOICES } }
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await mountNotice({ withDefault: true })
    await w.find('[data-testid="default-project-set"]').trigger('click')
    expect(w.find('[data-testid="default-project-save"]').attributes('disabled')).toBeDefined()
    await w.find('[data-testid="default-project-pick-0"]').setValue(P1)
    await w.find('[data-testid="default-project-editor"]').trigger('submit')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(DEFAULT, { method: 'PUT', body: { shares: [{ projectId: P1, pct: 100 }], tool: '*' } })
    expect(refreshes[DEFAULT]).toBe(1)
    expect(w.emitted('changed')).toHaveLength(1)
    expect(w.find('[data-testid="default-project-editor"]').exists()).toBe(false)
  })

  it('a split must add to 100 before it can be saved', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = { body: { defaults: [], choices: CHOICES } }
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await mountNotice({ withDefault: true })
    await w.find('[data-testid="default-project-set"]').trigger('click')
    await w.find('[data-testid="default-project-pick-0"]').setValue(P1)
    await w.find('[data-testid="default-project-add"]').trigger('click')
    await w.find('[data-testid="default-project-pick-1"]').setValue(P2)
    await w.find('[data-testid="default-project-pct-0"]').setValue('70')
    expect(w.find('[data-testid="default-project-problem"]').text()).toBe('The percentages add to 120; they must add to 100.')
    expect(w.find('[data-testid="default-project-save"]').attributes('disabled')).toBeDefined()
    await w.find('[data-testid="default-project-pct-1"]').setValue('30')
    await w.find('[data-testid="default-project-editor"]').trigger('submit')
    await flushPromises()
    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual({
      shares: [{ projectId: P1, pct: 70 }, { projectId: P2, pct: 30 }],
      tool: '*',
    })
  })

  it('Clear sends null for that tool', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = { body: { defaults: [{ tool: '*', fromDay: '2026-11-03', shares: [share(P1, 'Q3 Results Briefing')] }], choices: CHOICES } }
    const fetchMock = vi.fn().mockResolvedValue({})
    vi.stubGlobal('$fetch', fetchMock)
    const w = await mountNotice({ withDefault: true })
    await w.find('[data-testid="default-project-clear-*"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(DEFAULT, { method: 'PUT', body: { shares: null, tool: '*' } })
    expect(w.find('[data-testid="assignment-notice-message"]').text()).toContain('Default project cleared for all tools.')
  })

  it('a refused save keeps the editor open and shows the server\'s reason', async () => {
    replies[COVERAGE] = { body: none }
    replies[DEFAULT] = { body: { defaults: [], choices: CHOICES } }
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ data: { data: { detail: 'Q3 Results Briefing has ended.' } } }))
    const w = await mountNotice({ withDefault: true })
    await w.find('[data-testid="default-project-set"]').trigger('click')
    await w.find('[data-testid="default-project-pick-0"]').setValue(P1)
    await w.find('[data-testid="default-project-editor"]').trigger('submit')
    await flushPromises()
    expect(w.find('[data-testid="assignment-notice-failure"]').text()).toBe(
      'Your default project was not changed. Q3 Results Briefing has ended.',
    )
    expect(w.find('[data-testid="default-project-editor"]').exists()).toBe(true)
    expect(w.emitted('changed')).toBeUndefined()
  })

  it('a default read that fails says so; the notice still shows', async () => {
    replies[COVERAGE] = { body: { assignments: [assignment()], earliestDay: '2026-08-01' } }
    replies[DEFAULT] = { status: 500 }
    const w = await mountNotice({ withDefault: true })
    expect(w.find('[data-testid="assignment-notice-list"]').exists()).toBe(true)
    expect(w.find('[data-testid="default-project-error"]').text()).toContain("Couldn't load your default project")
  })
})
