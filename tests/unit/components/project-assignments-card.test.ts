// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import Card from '../../../app/components/projects/ProjectAssignmentsCard.vue'

const PROJECT = '9a1e0000-0000-4000-8000-000000000001'
const A1 = '9a1e0000-0000-4000-8000-0000000000a1'
const A2 = '9a1e0000-0000-4000-8000-0000000000a2'

const line = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'active',
  changeOf: null,
  pct: 100,
  units: ['Finance'],
  namedCount: 0,
  coveredCount: 236,
  fromDay: '2026-09-01',
  toDay: '2026-10-31',
  tools: null,
  ...over,
})

let asked: { url: string; opts: Record<string, unknown> } | null = null
const refresh = vi.fn()

function mountCard(data: unknown, error: unknown = null, early: unknown = undefined) {
  vi.stubGlobal('useLazyFetch', (url: { value: string }, opts: Record<string, unknown>) => {
    asked = { url: url.value, opts }
    return { data: ref(data), error: ref(error), refresh }
  })
  return mount(Card, {
    props: { projectId: PROJECT, ...(early === undefined ? {} : { early }) },
    global: { stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } },
  })
}
const text = (w: { text(): string }) => w.text().replace(/\s+/g, ' ')

afterEach(() => {
  vi.unstubAllGlobals()
  refresh.mockReset()
  asked = null
})

describe('ProjectAssignmentsCard', () => {
  it('reads the project\'s assignments in the browser only, so the page never waits for it', () => {
    mountCard({ lines: [], canAssign: true, runsProject: true, projectEnded: false })
    expect(asked!.url).toBe(`/api/v1/projects/${PROJECT}/assignments`)
    expect(asked!.opts.server).toBe(false)
    expect(asked!.opts.immediate).toBe(true)
  })

  it('draws one line per assignment: who, how many, the days and the tools, and names nobody', () => {
    const w = mountCard({
      lines: [line(A1), line(A2, { units: [], namedCount: 3, coveredCount: 3, pct: 40, toDay: null, tools: ['claude-code'] })],
      canAssign: false,
      runsProject: false,
      projectEnded: false,
    })
    const rows = w.findAll('[data-testid="project-assignment-line"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.findAll('p').map(text)).toEqual(['Everyone in Finance · 236 people', '1 Sep to 31 Oct 2026 · All tools'])
    expect(text(rows[1]!)).toContain('3 named people · 3 people · 40% of their usage')
    expect(text(rows[1]!)).toContain('from 1 Sep 2026, no end date')
    expect(w.find(`[data-testid="project-assignment-open-${A1}"]`).exists()).toBe(false)
    expect(w.find('[data-testid="project-assign-people"]').exists()).toBe(false)
  })

  it('whoever runs the project can open each one, and is asked to decide a waiting one', () => {
    const w = mountCard({
      lines: [line(A1), line(A2, { status: 'waiting' })],
      canAssign: false,
      runsProject: true,
      projectEnded: false,
    })
    const open = w.find(`[data-testid="project-assignment-open-${A1}"]`)
    expect(open.attributes('href')).toBe(`/assignments?id=${A1}`)
    expect(open.text()).toBe('Open')
    expect(w.find(`[data-testid="project-assignment-open-${A2}"]`).text()).toBe('Decide')
    const waiting = w.findAll('[data-testid="project-assignment-line"]')[1]!
    expect(waiting.attributes('data-status')).toBe('waiting')
    expect(text(waiting)).toContain('Nothing counts until then.')
  })

  it('a change that waits is marked as one', () => {
    const w = mountCard({ lines: [line(A2, { status: 'waiting', changeOf: A1 })], canAssign: false, runsProject: true, projectEnded: false })
    const row = w.find('[data-testid="project-assignment-line"]')
    expect(row.attributes('data-status')).toBe('change-waiting')
    expect(text(row)).toContain('Change waiting')
  })

  it('"Assign people" links to the editor on this project, for someone who may assign, with no card while nobody is assigned', () => {
    const w = mountCard({ lines: [], canAssign: true, runsProject: false, projectEnded: false })
    expect(w.find('[data-testid="project-assign-people"]').attributes('href')).toBe(`/assignments?assign=1&project=${PROJECT}`)
    expect(w.find('[data-testid="project-assignments"]').exists()).toBe(false)
  })

  it('an ended project offers no "Assign people", and still shows its assignments', () => {
    const none = mountCard({ lines: [], canAssign: true, runsProject: true, projectEnded: true })
    expect(none.find('[data-testid="project-assignments"]').exists()).toBe(false)
    const some = mountCard({ lines: [line(A1)], canAssign: true, runsProject: true, projectEnded: true })
    expect(some.find('[data-testid="project-assign-people"]').exists()).toBe(false)
    expect(some.findAll('[data-testid="project-assignment-line"]')).toHaveLength(1)
  })

  it('says so when the server listed only the first of them', () => {
    const lines = [line(A1), line(A2)]
    const cut = mountCard({ lines, more: true, canAssign: false, runsProject: true, projectEnded: false })
    const note = cut.find('[data-testid="project-assignments-more"]')
    expect(text(note)).toBe('Only the first 2 are listed here. Assignments has them all.')
    expect(note.find('a').attributes('href')).toBe('/assignments')
    const member = mountCard({ lines, more: true, canAssign: false, runsProject: false, projectEnded: false })
    expect(text(member.find('[data-testid="project-assignments-more"]'))).toBe('Only the first 2 are listed here.')
    const whole = mountCard({ lines, more: false, canAssign: false, runsProject: true, projectEnded: false })
    expect(whole.find('[data-testid="project-assignments-more"]').exists()).toBe(false)
  })

  it('draws nothing with no assignments for a viewer who could not make one', () => {
    const w = mountCard({ lines: [], canAssign: false, runsProject: true, projectEnded: false })
    expect(w.find('[data-testid="project-assignments"]').exists()).toBe(false)
  })

  it('draws nothing while the preview is off, for a viewer the route refuses, or before it has loaded', () => {
    for (const statusCode of [404, 403]) {
      expect(mountCard(null, { statusCode }).html()).toBe('<!--v-if-->')
    }
    expect(mountCard(null).html()).toBe('<!--v-if-->')
  })

  it("draws the page server render's read and starts none of its own", () => {
    const w = mountCard(null, null, {
      data: { projectId: PROJECT, lines: [line(A1)], canAssign: false, runsProject: true, projectEnded: false },
      status: null,
    })
    expect(asked!.opts.immediate).toBe(false)
    expect(w.findAll('[data-testid="project-assignment-line"]')).toHaveLength(1)
  })

  it('takes a refusal from the server render as the answer: draws nothing and reads nothing', () => {
    for (const status of [403, 404]) {
      const w = mountCard(null, null, { data: null, status })
      expect(asked!.opts.immediate).toBe(false)
      expect(w.html()).toBe('<!--v-if-->')
    }
  })

  it('reads in the browser when the server render failed, read another project, or read nothing', () => {
    const other = '9a1e0000-0000-4000-8000-000000000002'
    for (const early of [
      { data: null, status: 500 },
      { data: { projectId: other, lines: [line(A1)], canAssign: false, runsProject: true, projectEnded: false }, status: null },
      null,
    ]) {
      const w = mountCard(null, null, early)
      expect(asked!.opts.immediate).toBe(true)
      expect(w.find('[data-testid="project-assignment-line"]').exists()).toBe(false)
    }
  })

  it("the browser's own read replaces the server render's once it arrives", () => {
    const w = mountCard({ projectId: PROJECT, lines: [line(A1), line(A2)], canAssign: false, runsProject: true, projectEnded: false }, null, {
      data: { projectId: PROJECT, lines: [line(A1)], canAssign: false, runsProject: true, projectEnded: false },
      status: null,
    })
    expect(w.findAll('[data-testid="project-assignment-line"]')).toHaveLength(2)
  })

  it("a browser read that is refused hides the server render's lines", () => {
    const early = { data: { projectId: PROJECT, lines: [line(A1)], canAssign: false, runsProject: true, projectEnded: false }, status: null }
    for (const statusCode of [403, 404]) {
      expect(mountCard(null, { statusCode }, early).html()).toBe('<!--v-if-->')
    }
  })

  it('a failed read says so and can be tried again', async () => {
    const w = mountCard(null, { statusCode: 500 })
    expect(w.find('[data-testid="project-assignments"]').exists()).toBe(true)
    expect(text(w.find('[data-testid="project-assignments-error"]'))).toMatch(/^Couldn't load the project's assignments\. /)
    await w.find('button').trigger('click')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
