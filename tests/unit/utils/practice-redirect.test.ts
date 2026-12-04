import { describe, expect, it } from 'vitest'
import { practiceRedirectTarget } from '../../../app/utils/practice-redirect'

describe('practiceRedirectTarget', () => {
  it('sends an old practice link to the Region report drilled to that unit', () => {
    expect(practiceRedirectTarget('1D8BD4F3-C4EE-4880-9359-9B80272D2014')).toEqual({
      path: '/reporting',
      query: { scope: 'region', ou: '1d8bd4f3-c4ee-4880-9359-9b80272d2014' },
    })
  })

  it('reads the first value of a repeated param', () => {
    expect(practiceRedirectTarget(['9a1e0000-0000-4000-8000-000000000001', 'x'])).toEqual({
      path: '/reporting',
      query: { scope: 'region', ou: '9a1e0000-0000-4000-8000-000000000001' },
    })
  })

  it('an id the Region API would refuse (malformed, or a bad version or variant digit) lands on the Region report with no drill', () => {
    for (const bad of ['nope', '', undefined, '9a1e0000-0000-4000-8000-00000000000g', '../admin', '00000000-0000-0000-0000-000000000001']) {
      expect(practiceRedirectTarget(bad)).toEqual({ path: '/reporting', query: { scope: 'region' } })
    }
  })
})
