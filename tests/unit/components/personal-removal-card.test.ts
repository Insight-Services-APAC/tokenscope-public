// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import PersonalRemovalCard, { type PersonalRemovalData } from '../../../app/components/admin/PersonalRemovalCard.vue'

function data(over: Partial<PersonalRemovalData> = {}): PersonalRemovalData {
  return {
    enabled: false,
    retentionMonths: 13,
    refused: null,
    cutoff: '2025-10-01',
    perRunLimit: 500,
    wouldRemove: 3,
    alreadyRemoved: 2,
    kept: [
      { key: 'signed-in', label: 'Has signed in', count: 40 },
      { key: 'recent-usage', label: 'Has recent use', count: 7 },
    ],
    lastRun: null,
    ...over,
  }
}

describe('PersonalRemovalCard', () => {
  it('says it is off and how to switch it on', () => {
    const w = mount(PersonalRemovalCard, { props: { data: data() } })
    const text = w.get('[data-testid="personal-removal-intro"]').text()
    expect(text).toContain('off')
    expect(text).toContain('PERSONAL_FIELD_REMOVAL_ENABLED=true')
  })

  it('says it is on without the switch-on hint', () => {
    const w = mount(PersonalRemovalCard, { props: { data: data({ enabled: true }) } })
    const text = w.get('[data-testid="personal-removal-intro"]').text()
    expect(text).toContain('on')
    expect(text).not.toContain('PERSONAL_FIELD_REMOVAL_ENABLED')
  })

  it('shows the pseudonymous key sentence and its limits', () => {
    const w = mount(PersonalRemovalCard, { props: { data: data() } })
    const text = w.get('[data-testid="personal-removal-key-note"]').text()
    expect(text).toContain('A pseudonymous key is kept so a returning person is matched to their row')
    expect(text).toContain('email changes')
    expect(text).toContain('rotated or lost')
    expect(text).toContain('GitHub login')
  })

  it('shows the counts and every kept reason', () => {
    const w = mount(PersonalRemovalCard, { props: { data: data() } })
    expect(w.get('[data-testid="personal-removal-counts"]').text()).toContain('3')
    expect(w.get('[data-testid="personal-removal-kept-signed-in"]').text()).toContain('40')
    expect(w.get('[data-testid="personal-removal-kept-recent-usage"]').text()).toContain('Has recent use')
  })

  it('shows the last run when there is one', () => {
    const w = mount(PersonalRemovalCard, {
      props: { data: data({ lastRun: { finishedAt: '2026-11-26T03:00:10Z', removed: 2, eligible: 2 } }) },
    })
    expect(w.get('[data-testid="personal-removal-last-run"]').text()).toContain('2026-11-26')
  })

  it('shows only the refusal when the window is too short', () => {
    const w = mount(PersonalRemovalCard, { props: { data: data({ refused: 'retention-too-short' }) } })
    expect(w.find('[data-testid="personal-removal-refused"]').exists()).toBe(true)
    expect(w.find('[data-testid="personal-removal-counts"]').exists()).toBe(false)
  })
})
