// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import CountsTowardsParts from '../../../app/components/usage/CountsTowards.vue'
import TagSavedNote from '../../../app/components/home/TagSavedNote.vue'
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
