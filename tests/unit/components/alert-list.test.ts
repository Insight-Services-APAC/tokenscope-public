// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import AlertList from '../../../app/components/alerts/AlertList.vue'
import type { AlertListLine } from '../../../shared/alerts/menus'

const STUBS = {
  UiCard: { template: '<section><slot /></section>' },
  UiEyebrow: { template: '<h2><slot /></h2>' },
  UiButton: { template: '<button type="button" @click="$emit(\'click\')"><slot /></button>' },
  UiFetchErrorBanner: { template: '<div />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
  AlertsSendToPerson: { props: ['kind', 'subjectKey', 'testid'], template: '<div data-testid="send-panel">{{ subjectKey }}</div>' },
}

function line(over: Partial<AlertListLine> = {}): AlertListLine {
  return {
    kind: 'sync-conflict',
    label: 'Sync conflict',
    subjectKey: 'sync-conflict:1',
    conditionId: '9a1e0000-0000-4000-8000-0000000000c1',
    projectId: null,
    regionId: null,
    teammateId: null,
    line: 'Project ACME: budget differs',
    href: '/admin/reconciliation',
    facts: {},
    openedAt: '2026-11-18T08:00:00Z',
    lastSeenAt: '2026-11-18T09:00:00Z',
    clearedAt: null,
    episodes: 1,
    sent: [],
    countKey: `${over.kind ?? 'sync-conflict'}:${over.subjectKey ?? 'sync-conflict:1'}`,
    ...over,
  }
}

function mountList(menu: string, lines: AlertListLine[], props: Record<string, unknown> = {}) {
  vi.stubGlobal('useLazyFetch', () => ({
    data: ref({ title: '', lines }),
    error: ref(null),
    status: ref('success'),
    refresh: vi.fn(async () => {}),
  }))
  vi.stubGlobal('refreshNuxtData', vi.fn(async () => {}))
  return mount(AlertList, { props: { menu, ...props }, global: { stubs: STUBS } })
}

afterEach(() => vi.unstubAllGlobals())

describe('AlertList', () => {
  it('a line: its label, its text as a link, and the open count in the heading', () => {
    const w = mountList('admin-reconciliation', [line(), line({ subjectKey: 'sync-conflict:2', clearedAt: '2026-11-18T10:00:00Z' })])
    expect(w.find('h2').text()).toBe('Needs attention · 1')
    const first = w.findAll('[data-testid="alert-line-sync-conflict"]')[0]!
    expect(first.text()).toContain('Sync conflict')
    expect(first.find('a').attributes('href')).toBe('/admin/reconciliation')
  })

  it('the heading counts what the menu counts: people, for a kind counted by person', () => {
    const w = mountList('admin-usage-flags', [
      line({ kind: 'over-emission-escalated', subjectKey: 'a', countKey: 'person:p1' }),
      line({ kind: 'over-emission-escalated', subjectKey: 'b', countKey: 'person:p1' }),
    ])
    expect(w.find('h2').text()).toBe('Usage flags · 1')
  })

  it('a data health list says "healthy now" and how often it came and went', () => {
    const w = mountList('admin-diagnostics', [line({ kind: 'read-path-stale', clearedAt: '2026-11-18T10:00:00Z', episodes: 30 })])
    expect(w.find('[data-testid="alert-line-healthy"]').text()).toBe('Healthy now')
    expect(w.find('[data-testid="alert-line-episodes"]').text()).toBe('30 times this week')
  })

  it('a list without history never says "times this week"', () => {
    const w = mountList('my-projects', [line({ kind: 'over-budget', episodes: 3 })])
    expect(w.find('[data-testid="alert-line-episodes"]').exists()).toBe(false)
  })

  it('shows what was sent, to whom, by whom', () => {
    const w = mountList('admin-reconciliation', [line({ sent: [{ to: 'Ada', by: 'Grace', at: '2026-11-18T09:30:00Z' }, { to: 'Lin', by: 'Grace', at: '2026-11-18T09:00:00Z' }] })])
    expect(w.find('[data-testid="alert-line-sent"]').text().replace(/\s+/g, ' ')).toMatch(/^Sent to Ada by Grace, .+ \(and 1 more\)$/)
  })

  it('Send to a person on an admin list opens the panel for that line; never on My projects', async () => {
    const w = mountList('admin-reconciliation', [line()])
    await w.find('[data-testid="alert-line-send-sync-conflict"]').trigger('click')
    expect(w.find('[data-testid="send-panel"]').text()).toBe('sync-conflict:1')
    const mine = mountList('my-projects', [line({ kind: 'over-budget' })])
    expect(mine.find('[data-testid="alert-line-send-over-budget"]').exists()).toBe(false)
  })

  it('empty: the page\'s plain words; or nothing at all when the page hides it', () => {
    const w = mountList('admin-project-requests', [])
    expect(w.find('[data-testid="alert-list-admin-project-requests-empty"]').text()).toBe('No requests are waiting.')
    const hidden = mountList('my-projects', [], { hideWhenEmpty: true })
    expect(hidden.find('[data-testid="alert-list-my-projects"]').exists()).toBe(false)
  })
})
