export interface UnitPeopleUsage {
  totalUsd: number
  ownTagUsd: number
  ownDefaultUsd: number
  assignedUsd: number
  notBrokenDownUsd: number
  peopleWithUsage: number
  peopleSignedIn: number
  peopleNoAmount: number
  canAssign: boolean
}

export const UNIT_PEOPLE_PART_KEYS = ['own-tag', 'own-default', 'assigned', 'not-broken-down'] as const
export type UnitPeoplePartKey = (typeof UNIT_PEOPLE_PART_KEYS)[number]

export const UNIT_PEOPLE_PART_LABEL: Record<UnitPeoplePartKey, string> = {
  'own-tag': 'Tagged by the person',
  'own-default': 'Their default',
  assigned: 'Assigned by a manager',
  'not-broken-down': 'Not broken down yet',
}

export const UNIT_PEOPLE_PART_COLOUR: Record<UnitPeoplePartKey, string> = {
  'own-tag': 'var(--brand-harmony)',
  'own-default': 'var(--brand-harmony-lite)',
  assigned: 'var(--brand-vision)',
  'not-broken-down': 'hatch',
}

export interface UnitPeoplePart {
  key: UnitPeoplePartKey
  label: string
  usd: number
  colour: string
}

export function unitPeopleParts(u: UnitPeopleUsage): UnitPeoplePart[] {
  const usd: Record<UnitPeoplePartKey, number> = {
    'own-tag': u.ownTagUsd,
    'own-default': u.ownDefaultUsd,
    assigned: u.assignedUsd,
    'not-broken-down': u.notBrokenDownUsd,
  }
  return UNIT_PEOPLE_PART_KEYS.map((key) => ({
    key,
    label: UNIT_PEOPLE_PART_LABEL[key],
    usd: usd[key],
    colour: UNIT_PEOPLE_PART_COLOUR[key],
  }))
}

export function taggedByPeopleShare(u: Pick<UnitPeopleUsage, 'totalUsd' | 'ownTagUsd' | 'ownDefaultUsd'>): number | null {
  return u.totalUsd > 0 ? (u.ownTagUsd + u.ownDefaultUsd) / u.totalUsd : null
}

export function sumUnitPeople(units: readonly UnitPeopleUsage[]): UnitPeopleUsage {
  const out: UnitPeopleUsage = {
    totalUsd: 0,
    ownTagUsd: 0,
    ownDefaultUsd: 0,
    assignedUsd: 0,
    notBrokenDownUsd: 0,
    peopleWithUsage: 0,
    peopleSignedIn: 0,
    peopleNoAmount: 0,
    canAssign: false,
  }
  for (const u of units) {
    out.totalUsd += u.totalUsd
    out.ownTagUsd += u.ownTagUsd
    out.ownDefaultUsd += u.ownDefaultUsd
    out.assignedUsd += u.assignedUsd
    out.notBrokenDownUsd += u.notBrokenDownUsd
    out.peopleWithUsage += u.peopleWithUsage
    out.peopleSignedIn += u.peopleSignedIn
    out.peopleNoAmount += u.peopleNoAmount
    out.canAssign = out.canAssign || u.canAssign
  }
  return out
}

export function signedInOf(u: Pick<UnitPeopleUsage, 'peopleSignedIn' | 'peopleWithUsage'>): string {
  return `${u.peopleSignedIn.toLocaleString('en-US')} of ${u.peopleWithUsage.toLocaleString('en-US')}`
}

export function unclaimedUsd(u: Pick<UnitPeopleUsage, 'notBrokenDownUsd'>): number {
  return u.notBrokenDownUsd >= 0.005 ? u.notBrokenDownUsd : 0
}

export function noAmountNote(u: Pick<UnitPeopleUsage, 'peopleNoAmount'>): string | null {
  const n = u.peopleNoAmount
  if (n <= 0) return null
  return n === 1
    ? '1 person has usage with no dollar amount'
    : `${n.toLocaleString('en-US')} people have usage with no dollar amount`
}

export function assignedPartNote(o: { assignedPeople: number; assignedOtherUnitPeople: number }): {
  people: string
  otherUnits: string | null
} | null {
  if (o.assignedPeople <= 0) return null
  const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'}`
  return {
    people: count(o.assignedPeople),
    otherUnits: o.assignedOtherUnitPeople > 0 ? `includes ${count(o.assignedOtherUnitPeople)} from other units` : null,
  }
}

export function assignUnitPeopleHref(unitId: string): string {
  return `/assignments?assign=1&unit=${encodeURIComponent(unitId)}`
}
