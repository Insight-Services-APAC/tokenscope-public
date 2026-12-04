import { describe, it, expect } from 'vitest'
import { countOnlyKeysForAdminNav, countOnlyKeysForNavLink } from '../../../shared/alerts/menus'

describe('count-only keys (a badge that is not an alert)', () => {
  it('Placement shows the decision count on its Decisions tab and nowhere else', () => {
    expect(countOnlyKeysForAdminNav('org-setup')).toEqual(['placement-decisions'])
    expect(countOnlyKeysForAdminNav('placement-check')).toEqual([])
    expect(countOnlyKeysForAdminNav('projects')).toEqual([])
  })
  it('the Admin link in the header adds it to its total', () => {
    expect(countOnlyKeysForNavLink('/admin')).toEqual(['placement-decisions'])
    expect(countOnlyKeysForNavLink('/projects')).toEqual([])
  })
})
