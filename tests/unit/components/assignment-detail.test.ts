// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import AssignmentDetail from '../../../app/components/assignments/AssignmentDetail.vue'
import type { AssignmentPreview, AssignmentView } from '../../../shared/schemas/usage-assignment'

vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC'), isLocal: ref(false) }) }
})

const ID = '9a1e0000-0000-4000-8000-0000000000a1'
const CHANGE = '9a1e0000-0000-4000-8000-0000000000a2'
const P = '9a1e0000-0000-4000-8000-000000000001'
const TODAY = '2026-11-21'
const BASE = `/api/v1/assignments/${ID}`

const NONE = { edit: false, end: false, delete: false, decide: false, confirm: false }

function view(over: Partial<AssignmentView> = {}): AssignmentView {
  return {
    id: ID,
    status: 'active',
    replacesId: null,
    changeId: null,
    version: 3,
    shares: [{ projectId: P, projectName: 'Q3 Results Briefing', pct: 100, accepted: true, projectEnded: false }],
    people: [],
    peopleCount: 0,
    units: [{ id: '9a1e0000-0000-4000-8000-0000000000f1', name: 'Finance' }],
    coveredCount: 236,
    fromDay: '2026-09-01',
    toDay: '2026-11-30',
    tools: null,
    activity: null,
    note: null,
    createdBy: { id: 'x', name: 'Mara Lind', active: true },
    createdAt: '2026-09-01T08:00:00.000Z',
    lapseAt: null,
    confirmDue: null,
    updating: null,
    can: { ...NONE },
    ...over,
  }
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

type Call = { url: string; method: string; body?: unknown }
let calls: Call[]
let respond: (c: Call) => unknown

const STUBS = {
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
  ConfirmActionDialog: {
    props: ['open', 'title', 'confirmLabel', 'testid'],
    emits: ['cancel', 'confirm'],
    template: `<div v-if="open" :data-testid="testid + '-dialog'">
      <h3 :data-testid="testid + '-title'">{{ title }}</h3>
      <div :data-testid="testid + '-body'"><slot /></div>
      <button :data-testid="testid + '-cancel'" @click="$emit('cancel')">Cancel</button>
      <button :data-testid="testid + '-confirm'" @click="$emit('confirm')">{{ confirmLabel }}</button>
    </div>`,
  },
}

async function mountDetail(a: AssignmentView) {
  const w = mount(AssignmentDetail, { props: { a, today: TODAY }, global: { stubs: STUBS } })
  await flushPromises()
  return w
}
const text = (w: { text(): string }) => w.text().replace(/\s+/g, ' ')
const sent = () => calls.filter((c) => !c.url.endsWith('/preview'))

beforeEach(() => {
  calls = []
  respond = () => ({})
  vi.stubGlobal('$fetch', async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    const c = { url, method: opts.method ?? 'GET', body: opts.body }
    calls.push(c)
    if (url.endsWith('/preview')) return PREVIEW
    return respond(c)
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('what it says', () => {
  it('names who, the days, the project and its state, and reads the stored estimate in the present tense', async () => {
    const w = await mountDetail(view())
    expect(text(w.find('[data-testid="assignment-detail-who"]'))).toBe('Everyone in Finance · 236 people')
    expect(text(w.find('[data-testid="assignment-detail-towards"]'))).toBe('Counts towards Q3 Results Briefing')
    expect(w.find('[data-testid="assignment-detail-period"]').text()).toBe('1 Sep to 30 Nov 2026')
    expect(w.find('[data-testid="assignment-detail-state"]').attributes('data-state')).toBe('active')
    expect(calls[0]).toMatchObject({ url: `${BASE}/preview`, method: 'POST' })
    expect(calls[0]!.body).toBeUndefined()
    const headline = text(w.find('[data-testid="assignment-detail-estimate-headline"]'))
    expect(headline).toContain('counts towards Q3 Results Briefing (as of 21 Nov 2026, 14:05 UTC)')
    expect(headline).not.toContain('would count')
  })

  it('a waiting one says who is asked and when it lapses, and its estimate is what it would do', async () => {
    const w = await mountDetail(
      view({
        status: 'waiting',
        lapseAt: '2026-12-10T09:00:00.000Z',
        shares: [{ projectId: P, projectName: 'Q3 Results Briefing', pct: 100, accepted: false, projectEnded: false }],
      }),
    )
    expect(w.find('[data-testid="assignment-detail-state"]').attributes('data-state')).toBe('waiting')
    expect(text(w.find('[data-testid="assignment-detail-state"]'))).toContain('10 Dec 2026, 09:00 UTC')
    expect(text(w.find('[data-testid="assignment-detail-estimate-headline"]'))).toContain('would count towards')
  })

  it('a declined or lapsed one asks for no estimate', async () => {
    for (const status of ['declined', 'lapsed'] as const) {
      calls = []
      const w = await mountDetail(view({ status }))
      expect(w.find('[data-testid="assignment-detail-estimate"]').exists()).toBe(false)
      expect(calls).toHaveLength(0)
    }
  })

  it('an estimate that fails says so and can be asked for again', async () => {
    let fail = true
    vi.stubGlobal('$fetch', async (url: string) => {
      calls.push({ url, method: 'POST' })
      if (fail) throw Object.assign(new Error('500'), { statusCode: 500 })
      return PREVIEW
    })
    const w = await mountDetail(view())
    expect(text(w.find('[data-testid="assignment-detail-estimate-error"]'))).toContain('The estimate could not be worked out.')
    fail = false
    await w.find('[data-testid="assignment-detail-estimate-retry"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="assignment-detail-estimate-headline"]').exists()).toBe(true)
  })

  it('says the flags: updating with days left, a change waiting, the assigner gone, the 90-day question', async () => {
    const w = await mountDetail(
      view({
        toDay: null,
        changeId: CHANGE,
        updating: { daysLeft: 12 },
        createdBy: { id: 'x', name: 'Mara Lind', active: false },
        confirmDue: '2026-11-30',
        can: { ...NONE, confirm: true },
      }),
    )
    for (const key of ['updating', 'change', 'assigner-gone', 'confirm']) {
      expect(w.find(`[data-testid="assignment-flag-${key}"]`).exists(), key).toBe(true)
    }
    expect(text(w.find('[data-testid="assignment-flag-updating"]'))).toContain('12 days')
    expect(w.find('[data-testid="assignment-open-change"]').attributes('href')).toBe(`/assignments?id=${CHANGE}`)
  })

  it('a change links back to the assignment it would change', async () => {
    const w = await mountDetail(view({ id: CHANGE, status: 'waiting', replacesId: ID }))
    expect(w.find('[data-testid="assignment-open-original"]').attributes('href')).toBe(`/assignments?id=${ID}`)
    expect(text(w)).toContain('A change to an assignment')
  })
})

describe('what the viewer may do', () => {
  it('offers nothing the server did not allow', async () => {
    const w = await mountDetail(view())
    expect(w.find('[data-testid="assignment-detail-actions"]').findAll('button')).toHaveLength(0)
  })

  it('offers each action the server allows, and Change hands over to the editor', async () => {
    const w = await mountDetail(view({ can: { edit: true, end: true, delete: true, decide: false, confirm: false } }))
    const labels = w.find('[data-testid="assignment-detail-actions"]').findAll('button').map((b) => b.text())
    expect(labels).toEqual(['Change', 'End', 'Delete'])
    await w.find('[data-testid="assignment-edit"]').trigger('click')
    expect(w.emitted('edit')).toHaveLength(1)
    expect(sent()).toHaveLength(0)
  })

  it('the 90-day button shows only while the question is open', async () => {
    const asked = await mountDetail(view({ toDay: null, confirmDue: '2026-11-30', can: { ...NONE, confirm: true } }))
    expect(asked.find('[data-testid="assignment-confirm"]').exists()).toBe(true)
    const notAsked = await mountDetail(view({ toDay: null, confirmDue: null, can: { ...NONE, confirm: true } }))
    expect(notAsked.find('[data-testid="assignment-confirm"]').exists()).toBe(false)
  })
})

describe('the actions', () => {
  it('accept sends the decision with the version read and the note, after a confirm', async () => {
    const w = await mountDetail(view({ status: 'waiting', can: { ...NONE, decide: true } }))
    await w.find('[data-testid="assignment-accept"]').trigger('click')
    expect(sent()).toHaveLength(0)
    const body = text(w.find('[data-testid="assignment-action-body"]'))
    expect(body).toContain('Usage of 236 people then counts towards your project for ')
    expect(body).not.toContain('for from')
    const open = await mountDetail(view({ status: 'waiting', toDay: null, can: { ...NONE, decide: true } }))
    await open.find('[data-testid="assignment-accept"]').trigger('click')
    const openBody = text(open.find('[data-testid="assignment-action-body"]'))
    expect(openBody).toContain('then counts towards your project from ')
    expect(openBody).toContain(', no end date, unless a person says otherwise')
    expect(openBody).not.toContain('for from')
    await w.find('[data-testid="assignment-decision-note"]').setValue(' Fine by me ')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(sent()).toEqual([{ url: `${BASE}/decision`, method: 'POST', body: { decision: 'accept', version: 3, note: 'Fine by me' } }])
    expect(w.emitted('changed')![0]![0]).toMatchObject({ gone: false })
    expect(w.find('[data-testid="assignment-action-dialog"]').exists()).toBe(false)
  })

  it('decline sends decline with no note as null', async () => {
    const w = await mountDetail(view({ status: 'waiting', can: { ...NONE, decide: true } }))
    await w.find('[data-testid="assignment-decline"]').trigger('click')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(sent()[0]!.body).toEqual({ decision: 'decline', version: 3, note: null })
  })

  it('Cancel sends nothing', async () => {
    const w = await mountDetail(view({ status: 'waiting', can: { ...NONE, decide: true } }))
    await w.find('[data-testid="assignment-accept"]').trigger('click')
    await w.find('[data-testid="assignment-action-cancel"]').trigger('click')
    expect(sent()).toHaveLength(0)
    expect(w.emitted('changed')).toBeUndefined()
  })

  it('confirm answers the 90-day question', async () => {
    const w = await mountDetail(view({ toDay: null, confirmDue: '2026-11-30', can: { ...NONE, confirm: true } }))
    await w.find('[data-testid="assignment-confirm"]').trigger('click')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(sent()).toEqual([{ url: `${BASE}/confirm`, method: 'POST', body: undefined }])
  })

  it('end stops it today, and names the last day the server gave', async () => {
    respond = () => ({ id: ID, status: 'active', toDay: TODAY })
    const w = await mountDetail(view({ can: { ...NONE, end: true } }))
    await w.find('[data-testid="assignment-end"]').trigger('click')
    expect(w.find('[data-testid="assignment-end-day"]').exists()).toBe(false)
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(sent()).toEqual([{ url: `${BASE}/end`, method: 'POST', body: {} }])
    expect(w.emitted('changed')![0]![0]).toEqual({
      message: 'Ended. Its last day is 21 Nov 2026; what counted up to then stays counted.',
      gone: false,
    })
  })

  it('someone who may delete can end it on an earlier day', async () => {
    respond = () => ({ id: ID, status: 'active', toDay: '2026-10-31' })
    const w = await mountDetail(view({ can: { ...NONE, end: true, delete: true } }))
    await w.find('[data-testid="assignment-end"]').trigger('click')
    await w.find('[data-testid="assignment-end-day"]').setValue('2026-10-31')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(sent()[0]).toEqual({ url: `${BASE}/end`, method: 'POST', body: { toDay: '2026-10-31' } })
  })

  it('one that has not started is withdrawn whole, and is gone afterwards', async () => {
    respond = () => ({ id: ID, status: 'deleted', toDay: null })
    const w = await mountDetail(view({ fromDay: '2026-12-01', toDay: '2026-12-31', can: { ...NONE, end: true } }))
    expect(w.find('[data-testid="assignment-end"]').text()).toBe('Withdraw')
    await w.find('[data-testid="assignment-end"]').trigger('click')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(sent()[0]!.body).toEqual({})
    expect(w.emitted('changed')![0]![0]).toMatchObject({ gone: true })
  })

  it('delete says it undoes all of it, and sends DELETE', async () => {
    const w = await mountDetail(view({ can: { ...NONE, delete: true } }))
    await w.find('[data-testid="assignment-delete"]').trigger('click')
    const body = text(w.find('[data-testid="assignment-action-body"]'))
    expect(body).toContain('Deleting undoes all of it, from its first day')
    expect(body).toContain('Days on a project that has ended stay there, and so do days too old to change.')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(sent()).toEqual([{ url: BASE, method: 'DELETE', body: undefined }])
    const changed = w.emitted('changed')![0]![0] as { gone: boolean; message: string }
    expect(changed).toMatchObject({ gone: true })
    expect(changed.message).toContain('except days on a project that has ended and days too old to change')
  })

  it('a waiting request is withdrawn, not deleted', async () => {
    const w = await mountDetail(view({ status: 'waiting', can: { ...NONE, delete: true } }))
    expect(w.find('[data-testid="assignment-delete"]').text()).toBe('Withdraw')
  })

  it('shows a refusal in the server\'s words and keeps the dialog open', async () => {
    respond = () => {
      throw Object.assign(new Error('409'), {
        statusCode: 409,
        data: { data: { detail: 'It changed while you were reading it. Reload and decide again.' } },
      })
    }
    const w = await mountDetail(view({ status: 'waiting', can: { ...NONE, decide: true } }))
    await w.find('[data-testid="assignment-accept"]').trigger('click')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="assignment-action-error"]').text()).toBe('It changed while you were reading it. Reload and decide again.')
    expect(w.emitted('changed')).toBeUndefined()
  })

  it('an action that did not finish says the outcome is unknown', async () => {
    respond = () => {
      throw new Error('network')
    }
    const w = await mountDetail(view({ can: { ...NONE, delete: true } }))
    await w.find('[data-testid="assignment-delete"]').trigger('click')
    await w.find('[data-testid="assignment-action-confirm"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="assignment-action-error"]').text()).toContain('may or may not have been done')
  })
})
