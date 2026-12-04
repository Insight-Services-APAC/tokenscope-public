// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { stubActivityCardEnv } from '../../helpers/activity-card-env'
import ActivityCard from '../../../app/components/me/ActivityCard.vue'
import CountsTowardsParts from '../../../app/components/usage/CountsTowards.vue'
import TagSavedNote from '../../../app/components/home/TagSavedNote.vue'
import type { ActivityListResponse, ActivityRow } from '../../../shared/schemas/activity'
import type { CountsTowards, CountsTowardsPart } from '../../../shared/usage/counts-towards'

const part = (over: Partial<CountsTowardsPart>): CountsTowardsPart => ({
  basis: 'assigned',
  project_id: 'p-1',
  project_code: 'Q3-BRIEF',
  project_display_name: 'Q3 Results Briefing',
  project_ended: false,
  pct: 100,
  ...over,
})
const NONE = part({ basis: 'none', project_id: null, project_code: null, project_display_name: null })
const OWN_NONE = part({ basis: 'own-none', project_id: null, project_code: null, project_display_name: null })

const session = (id: string, counts_towards?: CountsTowards, over: Partial<ActivityRow> = {}): ActivityRow =>
  ({
    kind: 'session',
    id,
    day: '2026-11-10',
    tool: 'claude-code',
    project_id: null,
    project_code: null,
    project_display_name: null,
    activity: null,
    tokens: 1000,
    cost_usd: '9.12',
    attributed: false,
    cursor: `cur-${id}`,
    ts_last: '2026-11-10T11:00:00.000Z',
    ts_first: '2026-11-10T10:00:00.000Z',
    instance_id: 'inst-1',
    device_name: null,
    partly_ended: false,
    ended_project_code: null,
    ...(counts_towards ? { counts_towards } : {}),
    ...over,
  }) as ActivityRow

const day = (id: string, counts_towards: CountsTowards): ActivityRow =>
  ({
    kind: 'provider-day',
    id,
    day: '2026-11-09',
    tool: 'copilot-cli',
    project_id: null,
    project_code: null,
    project_display_name: null,
    activity: null,
    tokens: 4000,
    cost_usd: '7.00',
    attributed: false,
    cursor: `cur-${id}`,
    dismissed: false,
    counts_towards,
  }) as ActivityRow

const STUBS = {
  UiCard: { template: '<div><slot /></div>' },
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiEmptyState: { props: ['headline', 'sub'], template: '<div><slot /></div>' },
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
  UiAuxFetchError: true,
  UiToolPill: true,
  UsageModelBadge: true,
  Icon: true,
}
const MOCKS = {
  fmtUsd: (n: number | string) => `$${Number(n).toFixed(2)}`,
  fmtTokens: (n: number) => String(n),
  fmtTimeAgo: () => '2 hours ago',
}

async function mountCard(rows: ActivityRow[]) {
  const body: ActivityListResponse = { rows, next_cursor: null, has_more: false }
  vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(body))
  stubActivityCardEnv({})
  const w = mount(ActivityCard, { props: {}, global: { stubs: STUBS, mocks: MOCKS } })
  await flushPromises()
  return w
}

beforeEach(() => vi.restoreAllMocks())
afterEach(() => vi.unstubAllGlobals())

describe('CountsTowards: one row, its parts', () => {
  it('a single part shows the project and its chip, no percentage', () => {
    const w = mount(CountsTowardsParts, { props: { value: { parts: [part({})], frozen_project: null } } })
    expect(w.find('[data-testid="counts-towards-name"]').text()).toBe('Q3 Results Briefing')
    expect(w.find('[data-testid="counts-towards-chip"]').text()).toBe('assigned')
    expect(w.text()).not.toContain('%')
    expect(w.find('ul').attributes('aria-label')).toBe('Counts towards: Q3 Results Briefing (assigned)')
  })

  it('a split shows each project with its percentage', () => {
    const value: CountsTowards = {
      parts: [part({ pct: 60 }), part({ pct: 40, project_id: 'p-2', project_code: 'FIN-OPS', project_display_name: 'Finance operations' })],
      frozen_project: null,
    }
    const w = mount(CountsTowardsParts, { props: { value } })
    const items = w.findAll('li').map((li) => li.text())
    expect(items[0]).toContain('60%')
    expect(items[0]).toContain('Q3 Results Briefing')
    expect(items[1]).toContain('40%')
    expect(items[1]).toContain('Finance operations')
  })

  it.each([
    ['own-tag', 'you tagged'],
    ['own-default', 'your default'],
    ['assigned', 'assigned'],
    ['own-none', 'your answer'],
  ] as const)('basis %s reads "%s"', (basis, chip) => {
    const w = mount(CountsTowardsParts, { props: { value: { parts: [part({ basis })], frozen_project: null } } })
    expect(w.find('[data-testid="counts-towards-chip"]').text()).toBe(chip)
    expect(w.find('[data-testid="counts-towards-chip"]').attributes('title')).toBeTruthy()
  })

  it('nothing placed: "Not broken down yet", the unallocated chip and no reason chip', () => {
    const w = mount(CountsTowardsParts, { props: { value: { parts: [NONE], frozen_project: null } } })
    expect(w.find('[data-testid="counts-towards-name"]').text()).toBe('Not broken down yet')
    expect(w.find('[data-testid="counts-towards-unallocated"]').exists()).toBe(true)
    expect(w.find('[data-testid="counts-towards-chip"]').exists()).toBe(false)
  })

  it('an ended project is marked, and the fixed row gives the product owner\'s reason', () => {
    const value: CountsTowards = {
      parts: [part({ pct: 60, project_ended: true }), { ...NONE, pct: 40 }],
      frozen_project: { code: 'Q3-BRIEF', display_name: 'Q3 Results Briefing' },
    }
    const w = mount(CountsTowardsParts, { props: { value } })
    expect(w.find('[data-testid="counts-towards-ended"]').exists()).toBe(true)
    expect(w.find('[data-testid="counts-towards-frozen"]').text()).toBe(
      "Part of this counts towards Q3 Results Briefing, which has ended; the rest can't be changed.",
    )
  })
})

describe('ActivityCard: the "Counts towards" column', () => {
  it('with the preview off (no field) the table is what it was', async () => {
    const w = await mountCard([session('conv-a')])
    expect(w.find('[data-testid="activity-project-head"]').text()).toBe('Project')
    expect(w.find('[data-testid="activity-counts-conv-a"]').exists()).toBe(false)
    expect(w.find('[data-testid="retag-conv-a"]').text()).toBe('Tag')
  })

  it('with the field, the column says where each row counts and why, and the action is Change', async () => {
    const w = await mountCard([
      session('conv-a', { parts: [part({ basis: 'own-default' })], frozen_project: null }),
      day('22222222-2222-4222-8222-222222222222', { parts: [part({ pct: 60 }), { ...NONE, pct: 40 }], frozen_project: null }),
    ])
    expect(w.find('[data-testid="activity-project-head"]').text()).toBe('Counts towards')
    const a = w.find('[data-testid="activity-counts-conv-a"]')
    expect(a.text()).toContain('Q3 Results Briefing')
    expect(a.text()).toContain('your default')
    const d = w.find('[data-testid="activity-counts-22222222-2222-4222-8222-222222222222"]')
    expect(d.text()).toContain('60%')
    expect(d.text()).toContain('assigned')
    expect(d.text()).toContain('40%')
    expect(d.text()).toContain('Not broken down yet')
    expect(w.find('[data-testid="retag-conv-a"]').text()).toBe('Change')
  })

  it('Change opens the tag dialog, carrying the person\'s own "not on a project"', async () => {
    const w = await mountCard([
      session('conv-a', { parts: [OWN_NONE], frozen_project: null }),
      session('conv-b', { parts: [part({})], frozen_project: null }),
    ])
    await w.find('[data-testid="retag-conv-a"]').trigger('click')
    await w.find('[data-testid="retag-conv-b"]').trigger('click')
    const sent = w.emitted('retag')!
    expect(sent[0]![0]).toMatchObject({ session_id: 'conv-a', no_project: true, project_id: null })
    expect(sent[1]![0]).toMatchObject({ session_id: 'conv-b', no_project: false })
  })

  it('a row fixed on an ended budget says why and offers no Change', async () => {
    const w = await mountCard([
      session('conv-f', {
        parts: [part({ pct: 60, project_ended: true }), { ...NONE, pct: 40 }],
        frozen_project: { code: 'Q3-BRIEF', display_name: 'Q3 Results Briefing' },
      }),
    ])
    expect(w.find('[data-testid="activity-counts-conv-f"]').text()).toContain(
      "Part of this counts towards Q3 Results Briefing, which has ended; the rest can't be changed.",
    )
    expect(w.find('[data-testid="retag-conv-f"]').exists()).toBe(false)
    expect(w.find('[data-testid="details-conv-f"]').exists()).toBe(true)
  })
})

describe('TagSavedNote', () => {
  it('renders nothing without a note', () => {
    const w = mount(TagSavedNote, { props: { note: null } })
    expect(w.find('[data-testid="tag-saved-note"]').exists()).toBe(false)
  })

  it('says what was kept as a status, and can be dismissed', async () => {
    const w = mount(TagSavedNote, { props: { note: '3 kept: on a budget that has ended' } })
    const note = w.find('[data-testid="tag-saved-note"]')
    expect(note.attributes('role')).toBe('status')
    expect(note.text()).toContain('3 kept: on a budget that has ended. Usage on an ended budget stays there.')
    await w.find('[data-testid="tag-saved-note-dismiss"]').trigger('click')
    expect(w.emitted('dismiss')).toHaveLength(1)
  })
})
