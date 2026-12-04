// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DrawerBodyLines from '../../../app/components/inbox/DrawerBodyLines.vue'
import InboxDrawer from '../../../app/components/inbox/InboxDrawer.vue'

const LINK = { props: ['to'], template: '<a :href="to"><slot /></a>' }

const body = {
  module: true,
  lines: [
    { conditionId: 'c1', noticeId: null, facts: { line: 'Project Apollo ends on 30 Nov', href: '/projects/APOLLO' } },
    { conditionId: 'c2', noticeId: null, facts: { line: 'Project Zeus ends on 2 Dec', href: '//evil.example' } },
    { conditionId: null, noticeId: 'n1', facts: { line: 'Grace sent you a note', note: 'Can you check?' } },
  ],
}

describe('DrawerBodyLines', () => {
  it('one line per subject, its own link; an unsafe link is dropped; a note shows under its line', () => {
    const w = mount(DrawerBodyLines, { props: { body }, global: { stubs: { NuxtLink: LINK } } })
    const lines = w.findAll('[data-testid="drawer-line"]')
    expect(lines.map((l) => l.text().split('“')[0]!.trim())).toEqual([
      'Project Apollo ends on 30 Nov',
      'Project Zeus ends on 2 Dec',
      'Grace sent you a note',
    ])
    expect(lines[0]!.find('a').attributes('href')).toBe('/projects/APOLLO')
    expect(lines[1]!.find('a').exists()).toBe(false)
    expect(w.find('[data-testid="drawer-line-note"]').text()).toBe('“Can you check?”')
  })
})

describe('InboxDrawer', () => {
  const item = (b: Record<string, unknown>) => ({
    id: 'i1',
    category: 'project-ending-soon',
    severity: 'attention' as const,
    subject: '2 of your projects are ending',
    body: b,
    related_entity_kind: null,
    related_entity_id: null,
    ack_state: 'unread' as const,
    ack_at: null,
    created_at: '2026-11-18T00:00:00Z',
  })
  const stubs = { NuxtLink: LINK, UiButton: true, UiBadge: true, Icon: true }

  it('an item with several lines lists them', () => {
    const w = mount(InboxDrawer, { props: { item: item(body) } as never, global: { stubs } })
    expect(w.find('[data-testid="drawer-lines"]').exists()).toBe(true)
  })

  it('an item with one line keeps its kind\'s own body', () => {
    const one = { ...body.lines[0]!.facts, module: true, lines: [body.lines[0]] }
    const w = mount(InboxDrawer, { props: { item: item(one) } as never, global: { stubs } })
    expect(w.find('[data-testid="drawer-lines"]').exists()).toBe(false)
  })
})
