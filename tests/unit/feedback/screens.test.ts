// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, reactive, ref, type Ref } from 'vue'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { fakeCanvas, paint, read } from './fake-canvas'
import FeedbackSend from '../../../app/components/feedback/FeedbackSend.vue'
import FeedbackHost from '../../../app/components/feedback/FeedbackHost.vue'
import FeedbackPictureEditor from '../../../app/components/feedback/FeedbackPictureEditor.vue'
import FeedbackMine from '../../../app/components/feedback/FeedbackMine.vue'
import FeedbackAdminDetail from '../../../app/components/feedback/FeedbackAdminDetail.vue'
import FeedbackSettingsCard from '../../../app/components/admin/FeedbackSettingsCard.vue'
import { useFeedbackDrawer } from '../../../app/composables/useFeedback'
import { canvasOf } from '../../../app/utils/feedback-picture'
import type { AdminFeedbackDetail, MyFeedback } from '../../../shared/schemas/feedback'

const ID = '9a1e0000-0000-4000-8000-000000000001'

const state = new Map<string, Ref<unknown>>()
const route = reactive({ path: '/usage', query: {} as Record<string, string>, hash: '' })
const replace = vi.fn(async (to: { query: Record<string, string> }) => {
  route.query = to.query
})
const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
let answer: (url: string, method: string) => unknown
let wrapper: VueWrapper | undefined
let restore: () => void

beforeEach(() => {
  state.clear()
  calls.length = 0
  route.path = '/usage'
  route.query = {}
  replace.mockClear()
  answer = () => ({})
  restore = fakeCanvas()
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!state.has(key)) state.set(key, ref(init()))
    return state.get(key)
  })
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({ replace }))
  vi.stubGlobal('refreshNuxtData', vi.fn(async () => {}))
  vi.stubGlobal('$fetch', vi.fn(async (url: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body })
    return answer(url, opts.method ?? 'GET')
  }))
})
afterEach(() => {
  wrapper?.unmount()
  restore()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const page = () => new DOMWrapper(document.body)
const send = (props: Partial<{ pictures: boolean; issues: boolean; leftToday: number }> = {}) =>
  mount(FeedbackSend, { attachTo: document.body, props: { pictures: false, issues: false, leftToday: 10, ...props } })

describe('sending', () => {
  it('keeps the text when sending fails, offers Try again, and sends the path without its query', async () => {
    route.path = '/usage?who=Ava#top'
    answer = () => Promise.reject({ statusCode: 500, data: { statusMessage: 'The database is busy.' } })
    wrapper = send()
    await wrapper.find('textarea').setValue('Monday looks low')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('Monday looks low')
    expect(wrapper.find('[role="alert"]').text()).toBe('The database is busy.')
    expect(wrapper.find('[data-testid="feedback-send"]').text()).toBe('Try again')
    expect(calls[0]!.body).toMatchObject({ kind: 'wrong', text: 'Monday looks low', page_path: '/usage' })
    expect(calls[0]!.body).not.toHaveProperty('picture')

    answer = () => ({})
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Sent. The answer comes to your Inbox.')
  })

  it('says when the day is used up, and offers no picture while pictures are off', async () => {
    answer = () => Promise.reject({ statusCode: 429 })
    wrapper = send()
    expect(wrapper.find('[data-testid="feedback-picture"]').exists()).toBe(false)
    await wrapper.find('textarea').setValue('One more')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-testid="feedback-limit"]').text()).toContain('10 pieces of feedback today')
    expect(wrapper.find('[data-testid="feedback-send"]').attributes('disabled')).toBeDefined()
  })

  it('counts near the limit and says what goes with it', async () => {
    wrapper = send()
    expect(wrapper.find('[data-testid="feedback-count"]').exists()).toBe(false)
    await wrapper.find('textarea').setValue('x'.repeat(1900))
    expect(wrapper.find('[data-testid="feedback-count"]').text()).toBe('1900 of 2000')
    expect(wrapper.text()).toContain('this page (My usage), the app version and your browser.')
  })

  it('hides the drawer while the picture is taken and shows it again after a refusal', async () => {
    const track = { stop: vi.fn(), getSettings: () => ({ displaySurface: 'monitor' }) }
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }) } })
    wrapper = send({ pictures: true })
    await wrapper.find('[data-testid="feedback-take"]').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('conceal')).toEqual([[true], [false]])
    expect(wrapper.find('[data-testid="feedback-picture-problem"]').text()).toBe('That was more than this tab. Choose this tab.')
    expect(track.stop).toHaveBeenCalled()
    expect(document.activeElement).toBe(wrapper.find('[data-testid="feedback-take"]').element)
  })
})

describe('the picture editor, by keyboard', () => {
  const editor = () => {
    const source = canvasOf(200, 100)
    paint(source, 'secret')
    return mount(FeedbackPictureEditor, { attachTo: document.body, props: { source, issues: false } })
  }
  const box = () => wrapper!.find('[aria-label="Cover box 1"]')
  const style = () => box().attributes('style')!

  it('places a box, moves and resizes it, undoes, and exports what is covered', async () => {
    wrapper = editor()
    await wrapper.find('[data-testid="feedback-tool-cover"]').trigger('click', { detail: 0 })
    await nextTick()
    expect(document.activeElement).toBe(box().element)
    expect(wrapper.find('[data-testid="feedback-said"]').text()).toContain('Arrow keys move it')
    expect(style()).toContain('left: 35%')
    expect(style()).toContain('width: 30%')

    await box().trigger('keydown', { key: 'ArrowRight' })
    await box().trigger('keydown', { key: 'ArrowRight' })
    await box().trigger('keydown', { key: 'ArrowDown', shiftKey: true })
    expect(style()).toContain('left: 37%')
    expect(style()).toContain('height: 12%')

    await wrapper.find('[data-testid="feedback-undo"]').trigger('click')
    expect(style()).toContain('height: 10%')
    // why(invariant): the two moves were one run, so one more undo takes both back.
    await wrapper.find('[data-testid="feedback-undo"]').trigger('click')
    expect(style()).toContain('left: 35%')

    await wrapper.find('[data-testid="feedback-use"]').trigger('click')
    await flushPromises()
    const out = await read(wrapper.emitted<[Blob]>('use')![0]![0])
    expect(out.px[50 * 200 + 100]).toBe('black')
    expect(out.px[0]).toBe('secret')

    await wrapper.find('[data-testid="feedback-undo"]').trigger('click')
    expect(box().exists()).toBe(false)
  })

  it('numbers in order and renumbers when one is deleted', async () => {
    wrapper = editor()
    const tool = wrapper.find('[data-testid="feedback-tool-number"]')
    await tool.trigger('click', { detail: 0 })
    await tool.trigger('click', { detail: 0 })
    expect(wrapper.find('[aria-label="Number 2"]').exists()).toBe(true)
    await wrapper.find('[aria-label="Number 1"]').trigger('keydown', { key: 'Delete' })
    expect(wrapper.find('[aria-label="Number 1"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Number 2"]').exists()).toBe(false)
  })

  it('leaves the picture out', async () => {
    wrapper = editor()
    await wrapper.find('[data-testid="feedback-discard"]').trigger('click')
    expect(wrapper.emitted('discard')).toHaveLength(1)
    expect(wrapper.emitted('use')).toBeUndefined()
  })
})

describe('before and after the drawer opens', () => {
  it('asks for nothing until it is opened', async () => {
    answer = () => ({ can_send: true, pictures: false, issues: false, left_today: 10, items: [] })
    wrapper = mount(FeedbackHost, { attachTo: document.body })
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(calls).toEqual([])
    useFeedbackDrawer().open()
    await vi.waitFor(() => expect(calls.map((c) => c.url)).toEqual(['/api/v1/me/feedback']))
  })

  it('opens My feedback from the Inbox link and takes the parameter out of the address', async () => {
    answer = () => ({ can_send: true, pictures: false, issues: false, left_today: 10, items: [] })
    route.query = { feedback: ID, month: '2026-12' }
    wrapper = mount(FeedbackHost, { attachTo: document.body })
    await vi.waitFor(() => expect(page().find('[data-testid="feedback-none"]').exists()).toBe(true))
    expect(replace).toHaveBeenCalledWith({ query: { month: '2026-12' }, hash: '' })
  })

  it('leaves the parameter alone on the admin page, which uses it for the item it has open', async () => {
    route.path = '/admin/feedback'
    route.query = { feedback: ID }
    wrapper = mount(FeedbackHost, { attachTo: document.body })
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(replace).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
})

const item = (over: Partial<MyFeedback> = {}): MyFeedback => ({
  id: ID, name: '<img src=x>', kind: 'wrong', text: '<img src=x>', state: 'fixed', page_name: 'My usage', created_at: '2026-12-22T09:12:00Z',
  has_picture: false, has_issue: false, messages: [], ...over,
})

describe('My feedback', () => {
  it('shows what was typed as text, and deletes only after the confirmation', async () => {
    wrapper = mount(FeedbackMine, { attachTo: document.body, props: { items: [item()], canSend: true, focus: null } })
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).toContain('<img src=x>')
    await wrapper.find('[data-testid="feedback-delete"]').trigger('click')
    expect(calls).toEqual([])
    expect(wrapper.text()).toContain('An issue already made in GitHub stays there.')
    await wrapper.find('[data-testid="feedback-delete-confirm"]').trigger('click')
    await flushPromises()
    expect(calls).toEqual([{ url: `/api/v1/me/feedback/${ID}`, method: 'DELETE', body: undefined }])
    expect(wrapper.emitted('changed')).toHaveLength(1)
  })

  it('offers no Write back while feedback is off', () => {
    wrapper = mount(FeedbackMine, { props: { items: [item()], canSend: false, focus: null } })
    expect(wrapper.find('[data-testid="feedback-write-back"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="feedback-delete"]').exists()).toBe(true)
  })
})

describe('one item, for an admin', () => {
  const detail: AdminFeedbackDetail = {
    id: ID, name: 'Monday is low', kind: 'wrong', sender: 'Priya Iyer', page_name: 'My usage', created_at: '2026-12-22T09:12:00Z', state: 'new',
    has_picture: true, text: 'Monday is low', sender_role: 'developer', page_path: '/usage', app_version: '1.0.15', browser: 'Edge 143',
    messages: [], issue_url: null, issue_by_hand: true, issue_note: null, issue_draft: null,
  }

  it('asks for the picture only on the press, and saves an answer and a state in one go', async () => {
    answer = (url) => (url.endsWith('/picture') ? new Blob(['jpg'], { type: 'image/jpeg' }) : detail)
    wrapper = mount(FeedbackAdminDetail, {
      attachTo: document.body,
      props: { id: ID },
      global: { stubs: { AdminPageSkeleton: true } },
    })
    await flushPromises()
    expect(calls.map((c) => c.url)).toEqual([`/api/v1/admin/feedback/${ID}`])
    expect(wrapper.find('[data-testid="feedback-make-issue"]').exists()).toBe(false)

    await wrapper.find('[data-testid="feedback-show-picture"]').trigger('click')
    await vi.waitFor(() => expect(wrapper!.find('img').attributes('src')).toMatch(/^data:image\/jpeg;base64,/))
    expect(calls.at(-1)).toMatchObject({ url: `/api/v1/admin/feedback/${ID}/picture`, method: 'POST' })

    await wrapper.find('[data-testid="feedback-answer"]').setValue('Complete now.')
    await wrapper.findAll('button').find((b) => b.text() === 'Fixed')!.trigger('click')
    await wrapper.find('[data-testid="feedback-save"]').trigger('submit')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { text: 'Complete now.', state: 'fixed' } })
  })

  it('an answer that is saved late does not show or clear anything on the feedback opened since', async () => {
    const OTHER = '9a1e0000-0000-4000-8000-000000000002'
    const one = (id: string, text: string) => ({
      id, name: text, kind: 'wrong', sender: 'Priya Iyer', page_name: 'My usage', created_at: '2026-12-22T09:12:00.000Z', state: 'new', has_picture: false,
      text, sender_role: 'developer', page_path: '/usage', app_version: '1.0.15', browser: 'Edge 143', messages: [], issue_url: null, issue_by_hand: true, issue_note: null, issue_draft: null,
    })
    let saved!: (d: unknown) => void
    answer = (u, method) => (method === 'PATCH' ? new Promise((r) => (saved = r)) : u.endsWith(OTHER) ? one(OTHER, 'Second') : one(ID, 'First'))
    wrapper = mount(FeedbackAdminDetail, { attachTo: document.body, props: { id: ID }, global: { stubs: { AdminPageSkeleton: true } } })
    await flushPromises()
    await wrapper.find('[data-testid="feedback-answer"]').setValue('For the first')
    await wrapper.find('[data-testid="feedback-save"]').trigger('submit')
    await wrapper.setProps({ id: OTHER })
    await flushPromises()
    await wrapper.find('[data-testid="feedback-answer"]').setValue('For the second')
    saved({ ...one(ID, 'First'), state: 'noted' })
    await flushPromises()
    expect(wrapper.find('[data-testid="feedback-detail-text"]').text()).toBe('Second')
    expect((wrapper.find('[data-testid="feedback-answer"]').element as HTMLTextAreaElement).value).toBe('For the second')
  })

  it('shows an issue TokenScope made without a way to unlink it, and says what still waits', async () => {
    answer = () => ({ ...detail, issue_url: 'https://github.com/example/feedback/issues/3', issue_by_hand: false, issue_note: 'A message is not in GitHub yet.' })
    wrapper = mount(FeedbackAdminDetail, { attachTo: document.body, props: { id: ID }, global: { stubs: { AdminPageSkeleton: true } } })
    await flushPromises()
    expect(wrapper.find('[data-testid="feedback-issue-link"] a').attributes('href')).toBe('https://github.com/example/feedback/issues/3')
    expect(wrapper.find('[data-testid="feedback-issue-note"]').text()).toBe('A message is not in GitHub yet.')
    for (const gone of ['feedback-address-remove', 'feedback-make-issue', 'feedback-address']) expect(wrapper.find(`[data-testid="${gone}"]`).exists()).toBe(false)
  })

  it('keeps an answer and a state changed while the first are being saved', async () => {
    const one = {
      id: ID, name: 'First', kind: 'wrong', sender: 'Priya Iyer', page_name: 'My usage', created_at: '2026-12-22T09:12:00.000Z', state: 'new', has_picture: false,
      text: 'First', sender_role: 'developer', page_path: '/usage', app_version: '1.0.15', browser: 'Edge 143', messages: [], issue_url: null, issue_draft: null,
    }
    let saved!: (d: unknown) => void
    answer = (_u, method) => (method === 'PATCH' ? new Promise((r) => (saved = r)) : one)
    wrapper = mount(FeedbackAdminDetail, { attachTo: document.body, props: { id: ID }, global: { stubs: { AdminPageSkeleton: true } } })
    await flushPromises()
    const pick = (label: string) => wrapper!.findAll('button').find((b) => b.text() === label)!.trigger('click')
    await wrapper.find('[data-testid="feedback-answer"]').setValue('One')
    await pick('Noted')
    await wrapper.find('[data-testid="feedback-save"]').trigger('submit')
    await wrapper.find('[data-testid="feedback-answer"]').setValue('Two')
    await pick('Fixed')
    saved({ ...one, state: 'noted' })
    await flushPromises()
    await wrapper.find('[data-testid="feedback-save"]').trigger('submit')
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { text: 'Two', state: 'fixed' } })
  })
})

describe('a request that ends after the person has moved on', () => {
  it('sending keeps a draft typed since', async () => {
    let done!: (d: unknown) => void
    answer = () => new Promise((r) => (done = r))
    wrapper = send()
    await wrapper.find('textarea').setValue('First')
    await wrapper.find('form').trigger('submit')
    wrapper.unmount()
    wrapper = send()
    await wrapper.find('textarea').setValue('Second')
    done({})
    await flushPromises()
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('Second')
  })

  it('writing back keeps a reply begun on another item', async () => {
    const OTHER = '9a1e0000-0000-4000-8000-000000000002'
    let done!: (d: unknown) => void
    answer = () => new Promise((r) => (done = r))
    wrapper = mount(FeedbackMine, { attachTo: document.body, props: { items: [item(), { ...item(), id: OTHER }], canSend: true, focus: null } })
    await wrapper.find('[data-testid="feedback-write-back"]').trigger('click')
    await wrapper.find('textarea').setValue('For the first')
    await wrapper.find('form').trigger('submit')
    await wrapper.find(`[data-item="${OTHER}"] button`).trigger('click')
    await wrapper.find('[data-testid="feedback-write-back"]').trigger('click')
    await wrapper.find('textarea').setValue('For the second')
    done({})
    await flushPromises()
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('For the second')
  })
})

it.each([true, false])('an issue linked by hand can be unlinked only when the server says so (%s)', async (issue_by_hand) => {
  answer = () => ({
    id: ID, name: 'x', kind: 'wrong', sender: 'Priya Iyer', page_name: 'My usage', created_at: '2026-12-22T09:12:00Z', state: 'noted', has_picture: false,
    text: 'x', sender_role: 'developer', page_path: '/usage', app_version: '1.0.15', browser: 'Edge 143', messages: [],
    issue_url: 'https://github.com/example/feedback/issues/3', issue_by_hand, issue_note: null, issue_draft: null,
  })
  wrapper = mount(FeedbackAdminDetail, { props: { id: ID }, global: { stubs: { AdminPageSkeleton: true } } })
  await flushPromises()
  expect(wrapper.find('[data-testid="feedback-address-remove"]').exists()).toBe(issue_by_hand)
})

describe('who reads it', () => {
  it('names the people who build it only when issues are made by themselves', () => {
    wrapper = send()
    expect(wrapper.find('[data-testid="feedback-what-is-sent"]').text()).toMatch(/^Goes to your TokenScope admins with your name/)
    wrapper.unmount()
    wrapper = send({ issues: true })
    expect(wrapper.find('[data-testid="feedback-what-is-sent"]').text()).toMatch(/^Goes to your TokenScope admins and the people who build it, with your name/)
  })

  it.each([[false, 'Admins see exactly this picture.'], [true, 'Your TokenScope admins and the people who build it see exactly this picture.']])(
    'says so above the picture (issues: %s)',
    (issues, text) => {
      wrapper = mount(FeedbackPictureEditor, { props: { source: canvasOf(200, 100), issues } })
      expect(wrapper.find('[data-testid="feedback-who-sees"]').text()).toContain(text)
    },
  )
})

describe('the settings', () => {
  const off = { enabled: true, pictures: false, repository: 'https://github.com/example/feedback', issues: false, app_id: null }
  const at = (id: string) => wrapper!.find(`[data-testid="feedback-${id}"]`)
  async function open() {
    wrapper = mount(FeedbackSettingsCard, { attachTo: document.body, global: { stubs: { AdminPageSkeleton: true } } })
    await flushPromises()
  }

  it('asks for the App only when the issues are on, checks it on the press and shows the reason', async () => {
    answer = (url, method) => (url.endsWith('/check') ? { ok: false, reason: 'This repository is public.' } : method === 'PUT' ? { ...off, issues: true, app_id: '42' } : off)
    await open()
    expect(at('setting-app-id').exists()).toBe(false)
    await at('setting-issues').setValue(true)
    await at('setting-app-id').setValue('abc')
    await at('check').trigger('click')
    expect(at('check-result').text()).toMatch(/App id is a number/)
    await at('setting-app-id').setValue('42')
    expect(at('check-result').exists()).toBe(false)
    await at('check').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({ url: '/api/v1/admin/settings/feedback/check', method: 'POST', body: { repository: off.repository, app_id: '42' } })
    expect(at('check-result').text()).toBe('This repository is public.')
    await at('setting-save').trigger('submit')
    await flushPromises()
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ ...off, issues: true, app_id: '42' })
  })
})
