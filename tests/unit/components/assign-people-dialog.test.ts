// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import AssignPeopleDialog from '../../../app/components/assignments/AssignPeopleDialog.vue'
import type { AssignmentOptions, AssignmentPreview, AssignmentView } from '../../../shared/schemas/usage-assignment'

vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC'), isLocal: ref(false) }) }
})

const FIN = '9a1e0000-0000-4000-8000-0000000000f1'
const AP = '9a1e0000-0000-4000-8000-0000000000f2'
const SAL = '9a1e0000-0000-4000-8000-0000000000f3'
const P = '9a1e0000-0000-4000-8000-000000000001'
const Q = '9a1e0000-0000-4000-8000-000000000002'
const PERSON = '9a1e0000-0000-4000-8000-0000000000c9'

const OPTIONS: AssignmentOptions = {
  canAssign: true,
  orgTree: true,
  unitsMore: false,
  units: [
    { id: FIN, name: 'Finance', regionCode: 'emea', depth: 2, people: 236 },
    { id: AP, name: 'Accounts Payable', regionCode: 'emea', depth: 3, people: 12 },
    { id: SAL, name: 'Sales', regionCode: 'emea', depth: 2, people: 90 },
  ],
  tools: ['claude-code', 'copilot-agent'],
  earliestDay: '2025-11-01',
  today: '2026-11-21',
}

const PREVIEW: AssignmentPreview = {
  asOf: '2026-11-21T14:05:00.000Z',
  coveredCount: 236,
  amountsShown: true,
  wouldCount: [{ projectId: P, usd: 9500 }],
  staysTagged: 1900,
  staysDefault: 300,
  staysAssigned: 0,
  frozen: 0,
  noPriceTools: [],
  closedMonths: [],
  earliestDay: '2025-11-01',
  needsAcceptance: [],
  outsideAuthority: 0,
  budget: [],
}

type Call = { url: string; method: string; body?: Record<string, unknown>; query?: Record<string, unknown> }
let calls: Call[]
let preview: AssignmentPreview
let saveResult: (() => unknown) | null

function stubFetch() {
  vi.stubGlobal('$fetch', async (url: string, opts: { method?: string; body?: Record<string, unknown>; query?: Record<string, unknown> } = {}) => {
    const method = opts.method ?? 'GET'
    calls.push({ url, method, body: opts.body, query: opts.query })
    if (url === '/api/v1/assignments/projects') {
      return {
        projects: opts.query?.q
          ? [{ id: Q, code: 'BOARD', name: 'Board pack', regionCode: 'emea', runs: false }]
          : [{ id: P, code: 'Q3', name: 'Q3 Results Briefing', regionCode: 'emea', runs: true }],
      }
    }
    if (url === '/api/v1/assignments/people') {
      return { people: [{ id: PERSON, name: 'Noor Haddad', email: 'noor@x.test', unit: 'Sales', signedIn: false }] }
    }
    if (url === '/api/v1/assignments/preview') return preview
    if (saveResult) return saveResult()
    return { id: 'new-id', status: 'active' }
  })
}

const STUBS = { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }

async function mountDialog(props: Record<string, unknown> = {}) {
  const w = mount(AssignPeopleDialog, { props: { open: true, options: OPTIONS, ...props }, global: { stubs: STUBS } })
  await flushPromises()
  return w
}
const text = (w: { text(): string }) => w.text().replace(/\s+/g, ' ')
const settle = async () => {
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()
}

async function pickFinanceAndProject(w: Awaited<ReturnType<typeof mountDialog>>) {
  await w.find(`[data-testid="assign-unit-${FIN}"]`).trigger('change')
  await w.find(`[data-testid="assign-project-0-mine-${P}"]`).trigger('click')
  await w.find('[data-testid="assign-to"]').setValue('2026-11-30')
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  calls = []
  preview = PREVIEW
  saveResult = null
  stubFetch()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('who', () => {
  it('says what a unit means in the spec\'s words', async () => {
    const w = await mountDialog()
    expect(text(w.find('[data-testid="assign-unit-rule"]'))).toContain(
      "A unit means the people in it when the assignment is saved, each from the assignment's start, plus anyone who joins later, from the day they join. Someone who leaves stops counting the day they leave.",
    )
  })

  it('lists the units the viewer may pick with their head counts, and says who is picked', async () => {
    const w = await mountDialog()
    expect(text(w.find('[data-testid="assign-units"]'))).toContain('Finance 236 people')
    await w.find(`[data-testid="assign-unit-${FIN}"]`).trigger('change')
    expect(text(w.find('[data-testid="assign-who-line"]'))).toBe('Everyone in Finance · 236 people')
  })

  it('a unit under a picked one is included through it, and is not named twice', async () => {
    const w = await mountDialog()
    await w.find(`[data-testid="assign-unit-${AP}"]`).trigger('change')
    await w.find(`[data-testid="assign-unit-${FIN}"]`).trigger('change')
    const ap = w.find(`[data-testid="assign-unit-${AP}"]`)
    expect(ap.attributes('disabled')).toBeDefined()
    expect(text(w.find('[data-testid="assign-units"]'))).toContain('included through Finance')
    await w.find(`[data-testid="assign-project-0-mine-${P}"]`).trigger('click')
    await w.find('[data-testid="assign-to"]').setValue('2026-11-30')
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(calls.find((c) => c.url === '/api/v1/assignments' && c.method === 'POST')!.body!.units).toEqual([FIN])
  })

  it('opens on the unit it was asked for, and on no unit the viewer is not offered', async () => {
    expect(text((await mountDialog({ presetUnitId: SAL })).find('[data-testid="assign-who-line"]'))).toBe('Everyone in Sales · 90 people')
    expect((await mountDialog({ presetUnitId: '9a1e0000-0000-4000-8000-00000000dead' })).find('[data-testid="assign-who-line"]').exists()).toBe(false)
  })

  it('names people one by one, signed in or not', async () => {
    const w = await mountDialog()
    await w.find('[data-testid="assign-people-search"]').setValue('noor')
    await settle()
    const hit = w.find(`[data-testid="assign-people-hit-${PERSON}"]`)
    expect(text(hit)).toContain('has not signed in')
    await hit.trigger('click')
    expect(text(w.find('[data-testid="assign-who-line"]'))).toBe('1 named person')
  })

  it('with no org tree there are no units, and it says so', async () => {
    const w = await mountDialog({ options: { ...OPTIONS, orgTree: false, units: [] } })
    expect(w.find('[data-testid="assign-units"]').exists()).toBe(false)
    expect(text(w.find('[data-testid="assign-no-tree"]'))).toContain('no org tree')
  })

  it('says so when the server listed only the first of the units, and not otherwise', async () => {
    const whole = await mountDialog()
    expect(whole.find('[data-testid="assign-units-more"]').exists()).toBe(false)
    const cut = await mountDialog({ options: { ...OPTIONS, unitsMore: true } })
    expect(text(cut.find('[data-testid="assign-units-more"]'))).toBe(
      `Only the first ${OPTIONS.units.length} units are listed. For a unit that is not here, name its people below.`,
    )
  })
})

describe('the estimate', () => {
  it('is asked of the server once who, the days and the project are set, and is read in the spec\'s words', async () => {
    const w = await mountDialog()
    expect(w.find('[data-testid="assign-estimate-empty"]').exists()).toBe(true)
    expect(calls.some((c) => c.url === '/api/v1/assignments/preview')).toBe(false)
    await pickFinanceAndProject(w)
    const asked = calls.filter((c) => c.url === '/api/v1/assignments/preview')
    expect(asked.at(-1)).toMatchObject({
      method: 'POST',
      body: { shares: [{ projectId: P, pct: 100 }], people: [], units: [FIN], fromDay: '2026-11-01', toDay: '2026-11-30', tools: null },
    })
    expect(text(w.find('[data-testid="assign-estimate-headline"]'))).toBe(
      'About $9,500 of November usage would count towards Q3 Results Briefing (as of 21 Nov 2026, 14:05 UTC). It covers 236 people today.',
    )
    expect(text(w.find('[data-testid="assign-estimate-stays"]'))).toBe('$1,900 stays where people tagged it and $300 with their own defaults.')
  })

  it('shows no amounts for a small group', async () => {
    preview = { ...PREVIEW, coveredCount: 3, amountsShown: false, wouldCount: null, staysTagged: null, staysDefault: null, staysAssigned: null, frozen: null }
    const w = await mountDialog()
    await pickFinanceAndProject(w)
    const said = text(w.find('[data-testid="assign-estimate"]'))
    expect(said).toContain('Amounts are not shown for small groups.')
    expect(said).not.toContain('$')
  })

  it('names closed months and the manager who must accept, and the button asks rather than assigns', async () => {
    preview = { ...PREVIEW, closedMonths: ['2026-10'], needsAcceptance: [P] }
    const w = await mountDialog()
    await pickFinanceAndProject(w)
    expect(text(w.find('[data-testid="assign-estimate-closed"]'))).toContain('October 2026')
    expect(text(w.find('[data-testid="assign-estimate-acceptance"]'))).toContain('its manager is asked to accept first')
    expect(w.find('[data-testid="assign-save"]').text()).toBe('Ask to assign')
  })

  it('a note or a kind of work does not ask for the estimate again', async () => {
    const w = await mountDialog()
    await pickFinanceAndProject(w)
    const before = calls.filter((c) => c.url === '/api/v1/assignments/preview').length
    await w.find('[data-testid="assign-note"]').setValue('For the Q3 close')
    await w.find('[data-testid="assign-activity"]').setValue('reporting')
    await settle()
    expect(calls.filter((c) => c.url === '/api/v1/assignments/preview').length).toBe(before)
  })
})

describe('saving', () => {
  it('says what is missing and sends nothing', async () => {
    const w = await mountDialog()
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(text(w.find('[data-testid="assign-problems"]'))).toContain('Pick a unit, or at least one person.')
    expect(calls.some((c) => c.method !== 'GET')).toBe(false)
  })

  it('sends exactly what was picked and reports the result', async () => {
    const w = await mountDialog()
    await pickFinanceAndProject(w)
    await w.find('[data-testid="assign-all-tools"]').setValue(false)
    await w.find('[data-testid="assign-tool-claude-code"]').trigger('change')
    await w.find('[data-testid="assign-note"]').setValue('  For the Q3 close ')
    await w.find('form').trigger('submit')
    await flushPromises()
    const save = calls.find((c) => c.url === '/api/v1/assignments' && c.method === 'POST')!
    expect(save.body).toEqual({
      shares: [{ projectId: P, pct: 100 }],
      people: [],
      units: [FIN],
      fromDay: '2026-11-01',
      toDay: '2026-11-30',
      tools: ['claude-code'],
      activity: null,
      note: 'For the Q3 close',
    })
    expect(w.emitted('saved')).toEqual([[{ id: 'new-id', status: 'active' }]])
  })

  it('no end date sends a null last day and says it is confirmed every 90 days', async () => {
    const w = await mountDialog()
    await w.find(`[data-testid="assign-unit-${FIN}"]`).trigger('change')
    await w.find(`[data-testid="assign-project-0-mine-${P}"]`).trigger('click')
    await w.find('[data-testid="assign-open-ended"]').setValue(true)
    expect(text(w.find('[data-testid="assign-period"]'))).toContain('every 90 days')
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(calls.find((c) => c.url === '/api/v1/assignments' && c.method === 'POST')!.body!.toDay).toBeNull()
  })

  it('a split must add to 100 before it is sent', async () => {
    const w = await mountDialog()
    await pickFinanceAndProject(w)
    await w.find('[data-testid="assign-share-add"]').trigger('click')
    await w.find('[data-testid="assign-project-1-search"]').setValue('board')
    await settle()
    await w.find(`[data-testid="assign-project-1-hit-${Q}"]`).trigger('click')
    await w.find('[data-testid="assign-pct-1"]').setValue(30)
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(text(w.find('[data-testid="assign-problems"]'))).toContain('The shares add to 80%. They must add to 100%.')
    expect(calls.some((c) => c.url === '/api/v1/assignments' && c.method === 'POST')).toBe(false)
    await w.find('[data-testid="assign-pct-1"]').setValue(50)
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(calls.find((c) => c.url === '/api/v1/assignments' && c.method === 'POST')!.body!.shares).toEqual([
      { projectId: P, pct: 50 },
      { projectId: Q, pct: 50 },
    ])
  })

  it('shows a refusal in the server\'s words, with links to what is in the way', async () => {
    const IN_WAY = '9a1e0000-0000-4000-8000-0000000000aa'
    saveResult = () => {
      throw Object.assign(new Error('409'), {
        statusCode: 409,
        data: { data: { detail: 'Another assignment already covers some of these people or units for some of these days and tools. Change its dates or tools, or end it first.', inTheWay: [IN_WAY] } },
      })
    }
    const w = await mountDialog()
    await pickFinanceAndProject(w)
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(text(w.find('[data-testid="assign-save-error"]'))).toContain('Another assignment already covers some of these people')
    expect(w.find('[data-testid="assign-in-the-way-0"]').attributes('href')).toBe(`/assignments?id=${IN_WAY}`)
    expect(w.emitted('saved')).toBeUndefined()
  })

  it('a save that did not finish says the outcome is unknown, never that it failed', async () => {
    saveResult = () => {
      throw new Error('network')
    }
    const w = await mountDialog()
    await pickFinanceAndProject(w)
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(text(w.find('[data-testid="assign-save-error"]'))).toContain('may or may not have been made')
  })
})

describe('changing an assignment', () => {
  const EDITING: AssignmentView = {
    id: '9a1e0000-0000-4000-8000-0000000000a1',
    status: 'active',
    replacesId: null,
    changeId: null,
    version: 4,
    shares: [{ projectId: P, projectName: 'Q3 Results Briefing', pct: 100, accepted: true, projectEnded: false }],
    people: [{ id: PERSON, name: 'Noor Haddad' }],
    peopleCount: 1,
    units: [
      { id: FIN, name: 'Finance' },
      { id: '9a1e0000-0000-4000-8000-0000000000f9', name: 'Legal' },
    ],
    coveredCount: 250,
    fromDay: '2026-09-01',
    toDay: null,
    tools: ['claude-code'],
    activity: 'reporting',
    note: 'Q3',
    createdBy: { id: 'x', name: 'Mara Lind', active: true },
    createdAt: '2026-09-01T08:00:00.000Z',
    lapseAt: null,
    confirmDue: '2026-12-01',
    updating: null,
    can: { edit: true, end: true, delete: true, decide: false, confirm: true },
  }

  it('opens as it stands, keeps a unit the viewer is not offered, and saves with its version', async () => {
    const w = await mountDialog({ editing: EDITING })
    expect(w.find('h2').text()).toBe('Change this assignment')
    expect(text(w.find('[data-testid="assign-kept-units"]'))).toContain('Everyone in Legal stays on it')
    expect((w.find('[data-testid="assign-from"]').element as HTMLInputElement).value).toBe('2026-09-01')
    expect((w.find('[data-testid="assign-open-ended"]').element as HTMLInputElement).checked).toBe(true)
    await settle()
    expect(calls.filter((c) => c.url === '/api/v1/assignments/preview').at(-1)!.body).toMatchObject({ assignmentId: EDITING.id })
    await w.find('form').trigger('submit')
    await flushPromises()
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.url).toBe(`/api/v1/assignments/${EDITING.id}`)
    expect(put.body).toEqual({
      shares: [{ projectId: P, pct: 100 }],
      people: [PERSON],
      units: [FIN, '9a1e0000-0000-4000-8000-0000000000f9'],
      fromDay: '2026-09-01',
      toDay: null,
      tools: ['claude-code'],
      activity: 'reporting',
      note: 'Q3',
      version: 4,
    })
  })
})

describe('closing', () => {
  it('Cancel closes and sends nothing', async () => {
    const w = await mountDialog()
    await w.find('[data-testid="assign-cancel"]').trigger('click')
    expect(w.emitted('close')).toHaveLength(1)
    expect(calls.some((c) => c.method !== 'GET')).toBe(false)
  })

  it('draws nothing while closed', async () => {
    const w = await mountDialog({ open: false })
    expect(w.find('[data-testid="assign-dialog"]').exists()).toBe(false)
  })
})
