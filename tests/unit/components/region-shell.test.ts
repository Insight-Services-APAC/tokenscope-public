import { describe, expect, it } from 'vitest'
import { showsAllRegions } from '../../../app/components/reporting/region-shell'
import { practiceRedirectTarget } from '../../../app/utils/practice-redirect'
import { ALL_REGIONS } from '../../../shared/reports/types'

const OU = '9a1e0000-0000-4000-8000-000000000001'

describe('showsAllRegions', () => {
  it('an all-regions reader opening an old practice link gets that unit, not the whole-company view', () => {
    const target = practiceRedirectTarget(OU) as { query: Record<string, string> }
    expect(showsAllRegions(target.query.region ?? null, target.query.ou ?? null, 'all-regions')).toBe(false)
  })

  it('an all-regions reader with no drill lands on the whole-company view', () => {
    expect(showsAllRegions(null, null, 'all-regions')).toBe(true)
  })

  it('an explicit all-regions request stays all regions', () => {
    expect(showsAllRegions(ALL_REGIONS, null, 'own-region')).toBe(true)
  })

  it('a named region or an unknown grant gets the one-region width', () => {
    expect(showsAllRegions('9a1e0000-0000-4000-8000-000000000002', null, 'all-regions')).toBe(false)
    expect(showsAllRegions(null, null, null)).toBe(false)
    expect(showsAllRegions(null, null, undefined)).toBe(false)
    expect(showsAllRegions(null, OU, 'own-region')).toBe(false)
  })
})
