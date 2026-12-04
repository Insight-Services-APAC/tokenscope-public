// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  NOT_IN_A_REGION,
  activityTagLabel,
  blankIfEmpty,
  humaniseCodeSentence,
  humaniseCodeTitle,
  looksLikeCode,
  regionName,
  regionPath,
  unitName,
} from '../../shared/admin/names'
import { UNASSIGNED_REGION_CODE, UNPLACED_UNIT_CODE } from '../../shared/placement/holding-nodes'

describe('regionName', () => {
  it('says "Not in a region" for the holding region, whatever its stored name', () => {
    expect(regionName({ code: UNASSIGNED_REGION_CODE, display_name: 'Unassigned' })).toBe(NOT_IN_A_REGION)
    expect(regionName({ code: UNASSIGNED_REGION_CODE })).toBe('Not in a region')
  })
  it('uses the display name when it is a name', () => {
    expect(regionName({ code: 'apac', display_name: 'Asia-Pacific' })).toBe('Asia-Pacific')
  })
  it('turns a slug into a name when the display name is the slug or missing', () => {
    expect(regionName({ code: 'global-it', display_name: 'global-it' })).toBe('Global IT')
    expect(regionName({ code: 'global-it', display_name: '' })).toBe('Global IT')
    expect(regionName({ code: 'apac' })).toBe('APAC')
  })
})

describe('unitName', () => {
  it('says "Unplaced" for the holding unit and never its code', () => {
    expect(unitName({ code: UNPLACED_UNIT_CODE, display_name: UNPLACED_UNIT_CODE })).toBe('Unplaced')
  })
  it('keeps a real display name and falls back to the code in words', () => {
    expect(unitName({ code: 'apac-aibs', display_name: 'AI Business Solutions' })).toBe('AI Business Solutions')
    expect(unitName({ code: 'apac-aibs', display_name: null })).toBe('APAC Aibs')
  })
})

describe('humanising', () => {
  it('title-cases with acronyms', () => {
    expect(humaniseCodeTitle('global-it')).toBe('Global IT')
    expect(humaniseCodeTitle('__unassigned__')).toBe('Unassigned')
  })
  it('sentence-cases a tag slug', () => {
    expect(humaniseCodeSentence('development')).toBe('Development')
    expect(humaniseCodeSentence('code-review')).toBe('Code review')
  })
  it('activityTagLabel capitalises a bare slug and leaves a typed label alone', () => {
    expect(activityTagLabel('development')).toBe('Development')
    expect(activityTagLabel('Spike')).toBe('Spike')
    expect(activityTagLabel('Code review')).toBe('Code review')
  })
  it('looksLikeCode tells a code from a name', () => {
    expect(looksLikeCode('__unassigned__')).toBe(true)
    expect(looksLikeCode('global-it')).toBe(true)
    expect(looksLikeCode('Global IT')).toBe(false)
  })
})

describe('regionPath', () => {
  const id = '9a1e0000-0000-4000-8000-000000000001'
  it('uses the code for an ordinary region', () => {
    expect(regionPath({ id, code: 'apac' })).toBe('/admin/regions/apac')
  })
  it('keeps the id for the holding region, whose code is not an address', () => {
    expect(regionPath({ id, code: UNASSIGNED_REGION_CODE })).toBe(`/admin/regions/${id}`)
  })
})

describe('blankIfEmpty', () => {
  it('blanks the em dash a shared formatter returns and keeps real text', () => {
    expect(blankIfEmpty('—')).toBe('')
    expect(blankIfEmpty('12 Nov 2026')).toBe('12 Nov 2026')
  })
})
