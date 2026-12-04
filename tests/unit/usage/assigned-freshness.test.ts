// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { assignedFreshnessChip, assignedFreshnessText } from '../../../shared/usage/assigned-freshness'

const AT = '21 Nov 2026, 14:37'

describe('assigned usage: how current it is, in words', () => {
  it('routine lag gets no chip, only a quiet "as of"', () => {
    expect(assignedFreshnessChip('current')).toBeNull()
    expect(assignedFreshnessText('current', AT, 'assigned')).toBe(`as of ${AT}`)
    expect(assignedFreshnessText('current', AT, 'total')).toBe(`assigned usage as of ${AT}`)
  })

  it('a change not in the figures yet says a change is coming', () => {
    expect(assignedFreshnessChip('updating')).toBe('Updating')
    expect(assignedFreshnessText('updating', AT, 'assigned')).toBe(`a change is still being worked in; as of ${AT}`)
    expect(assignedFreshnessText('updating', AT, 'total')).toBe(
      `a change to assigned usage is still being worked in; assigned usage as of ${AT}`,
    )
    expect(assignedFreshnessText('updating', null, 'assigned')).toBe('still being worked out')
    expect(assignedFreshnessText('updating', null, 'total')).toBe('assigned usage is still being worked out')
  })

  it('a stopped worker says the figures are behind, not that a change is coming', () => {
    expect(assignedFreshnessChip('behind')).toBe('Behind')
    for (const what of ['assigned', 'total'] as const) {
      const text = assignedFreshnessText('behind', AT, what)
      expect(text).toContain('behind')
      expect(text).toContain(`last updated ${AT}`)
      expect(text).not.toContain('change')
    }
  })

  it('a whole project total (issue 751) says "totals", in sentence case', () => {
    expect(assignedFreshnessText('current', AT, 'project-total')).toBe(`Totals as of ${AT}`)
    expect(assignedFreshnessText('updating', AT, 'project-total')).toBe(
      `A change is still being worked in; totals as of ${AT}`,
    )
    expect(assignedFreshnessText('updating', null, 'project-total')).toBe('Totals are still being worked out')
    expect(assignedFreshnessText('behind', AT, 'project-total')).toBe(`Totals are behind; last updated ${AT}`)
    expect(assignedFreshnessText('behind', null, 'project-total')).toBe('Totals are behind; last updated never')
    expect(assignedFreshnessText('current', null, 'project-total')).toBe('')
  })

  it('writes no em dash (the copy rule for everything a person reads)', () => {
    for (const state of ['current', 'updating', 'behind'] as const) {
      for (const what of ['assigned', 'total', 'project-total'] as const) {
        for (const at of [AT, null]) expect(assignedFreshnessText(state, at, what)).not.toMatch(/[—–]/)
      }
    }
  })
})
