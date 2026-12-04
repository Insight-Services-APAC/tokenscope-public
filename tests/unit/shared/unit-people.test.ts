import { describe, it, expect } from 'vitest'
import {
  UNIT_PEOPLE_PART_KEYS,
  assignUnitPeopleHref,
  assignedPartNote,
  noAmountNote,
  signedInOf,
  sumUnitPeople,
  taggedByPeopleShare,
  unclaimedUsd,
  unitPeopleParts,
  type UnitPeopleUsage,
} from '../../../shared/reports/unit-people'

const unit = (over: Partial<UnitPeopleUsage> = {}): UnitPeopleUsage => ({
  totalUsd: 100,
  ownTagUsd: 14,
  ownDefaultUsd: 6,
  assignedUsd: 0,
  notBrokenDownUsd: 80,
  peopleWithUsage: 236,
  peopleSignedIn: 24,
  peopleNoAmount: 0,
  canAssign: false,
  ...over,
})

describe('the coverage headline', () => {
  it('is own tag plus own default over the total', () => {
    expect(taggedByPeopleShare(unit())).toBeCloseTo(0.2, 10)
  })

  it('does not move when an assignment places what nobody had placed', () => {
    const before = unit()
    const after = unit({ assignedUsd: 80, notBrokenDownUsd: 0 })
    expect(taggedByPeopleShare(after)).toBe(taggedByPeopleShare(before))
  })

  it('never counts assigned usage as tagged, however much of it there is', () => {
    expect(taggedByPeopleShare(unit({ ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 100, notBrokenDownUsd: 0 }))).toBe(0)
  })

  it('is null, not 0%, when there is no usage to take a share of', () => {
    expect(taggedByPeopleShare(unit({ totalUsd: 0, ownTagUsd: 0, ownDefaultUsd: 0, notBrokenDownUsd: 0 }))).toBeNull()
  })
})

describe('the four parts', () => {
  it('come in the bar\'s order with the legend\'s words and colours, zero parts included', () => {
    const parts = unitPeopleParts(unit({ assignedUsd: 0 }))
    expect(parts.map((p) => p.key)).toEqual([...UNIT_PEOPLE_PART_KEYS])
    expect(parts.map((p) => p.label)).toEqual([
      'Tagged by the person',
      'Their default',
      'Assigned by a manager',
      'Not broken down yet',
    ])
    expect(parts.map((p) => p.usd)).toEqual([14, 6, 0, 80])
    expect(parts.map((p) => p.colour)).toEqual([
      'var(--brand-harmony)',
      'var(--brand-harmony-lite)',
      'var(--brand-vision)',
      'hatch',
    ])
  })
})

describe('several units as one figure', () => {
  it('adds every part and every count; may assign when any unit may', () => {
    const all = sumUnitPeople([
      unit({ canAssign: false }),
      unit({ totalUsd: 50, ownTagUsd: 10, ownDefaultUsd: 0, assignedUsd: 30, notBrokenDownUsd: 10, peopleWithUsage: 4, peopleSignedIn: 1, peopleNoAmount: 2, canAssign: true }),
    ])
    expect(all).toEqual({
      totalUsd: 150,
      ownTagUsd: 24,
      ownDefaultUsd: 6,
      assignedUsd: 30,
      notBrokenDownUsd: 90,
      peopleWithUsage: 240,
      peopleSignedIn: 25,
      peopleNoAmount: 2,
      canAssign: true,
    })
    expect(taggedByPeopleShare(all)).toBeCloseTo(0.2, 10)
  })

  it('no units is a zero figure with nothing to take a share of', () => {
    const none = sumUnitPeople([])
    expect(none.totalUsd).toBe(0)
    expect(none.canAssign).toBe(false)
    expect(taggedByPeopleShare(none)).toBeNull()
  })
})

describe('the words', () => {
  it('"24 of 236", with thousands separated', () => {
    expect(signedInOf(unit())).toBe('24 of 236')
    expect(signedInOf(unit({ peopleSignedIn: 31, peopleWithUsage: 1140 }))).toBe('31 of 1,140')
    expect(signedInOf(unit({ peopleSignedIn: 0, peopleWithUsage: 236 }))).toBe('0 of 236')
  })

  it('unclaimed money is shown from half a cent, never as "$0.00 nobody has claimed"', () => {
    expect(unclaimedUsd(unit())).toBe(80)
    expect(unclaimedUsd(unit({ notBrokenDownUsd: 0.004 }))).toBe(0)
    expect(unclaimedUsd(unit({ notBrokenDownUsd: 0.005 }))).toBe(0.005)
    expect(unclaimedUsd(unit({ notBrokenDownUsd: 0 }))).toBe(0)
  })

  it('people whose usage has no dollar amount are said in words, one or many, or not at all', () => {
    expect(noAmountNote(unit())).toBeNull()
    expect(noAmountNote(unit({ peopleNoAmount: 1 }))).toBe('1 person has usage with no dollar amount')
    expect(noAmountNote(unit({ peopleNoAmount: 1200 }))).toBe('1,200 people have usage with no dollar amount')
  })

  it('the assigned part of a project row: the people, and those from other units only when there are any', () => {
    expect(assignedPartNote({ assignedPeople: 0, assignedOtherUnitPeople: 0 })).toBeNull()
    expect(assignedPartNote({ assignedPeople: 1, assignedOtherUnitPeople: 0 })).toEqual({ people: '1 person', otherUnits: null })
    expect(assignedPartNote({ assignedPeople: 227, assignedOtherUnitPeople: 1 })).toEqual({
      people: '227 people',
      otherUnits: 'includes 1 person from other units',
    })
    expect(assignedPartNote({ assignedPeople: 1500, assignedOtherUnitPeople: 1200 })).toEqual({
      people: '1,500 people',
      otherUnits: 'includes 1,200 people from other units',
    })
  })

  it('the link opens the assignment editor on that unit', () => {
    expect(assignUnitPeopleHref('9a1e0000-0000-4000-8000-000000000001')).toBe(
      '/assignments?assign=1&unit=9a1e0000-0000-4000-8000-000000000001',
    )
  })

  it('no em dash in any of the words', () => {
    const words = [
      ...unitPeopleParts(unit()).map((p) => p.label),
      signedInOf(unit()),
      noAmountNote(unit({ peopleNoAmount: 3 })) ?? '',
      assignedPartNote({ assignedPeople: 3, assignedOtherUnitPeople: 2 })?.otherUnits ?? '',
    ].join(' ')
    expect(words).not.toMatch(/[–—]/)
  })
})
