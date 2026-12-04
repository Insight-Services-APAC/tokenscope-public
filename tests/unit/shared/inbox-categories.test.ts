import { describe, it, expect } from 'vitest'
import { ALERT_KINDS, RETIRED_CATEGORIES } from '../../../server/alerts/kinds'
import {
  INBOX_CATEGORY_GROUPS,
  INBOX_CATEGORY_INFO,
  KNOWN_INBOX_CATEGORIES,
  categoriesInGroup,
  inboxCategoryBadge,
  inboxCategoryGroup,
  inboxCategoryLabel,
} from '../../../shared/inbox/categories'
import { INBOX_CATEGORIES } from '../../../shared/schemas/inbox'

function serverCategories(): string[] {
  return [...new Set<string>([...ALERT_KINDS.map((k) => k.kind), ...RETIRED_CATEGORIES])].sort()
}

describe('inbox categories', () => {
  const written = serverCategories()

  it('finds what the module declares (the list is live)', () => {
    expect(written.length).toBeGreaterThan(20)
    expect(written).toContain('went-silent')
    expect(written).toContain('ops-alert')
  })

  it.each(written.map((c) => [c]))('%s has a label and a group', (category) => {
    const info = (INBOX_CATEGORY_INFO as Record<string, { label: string; group: string }>)[category]
    expect(info, `${category} is written by the server but has no entry in shared/inbox/categories.ts`).toBeDefined()
    expect(info!.label).toMatch(/^[A-Z]/)
    expect(info!.label).not.toMatch(/[a-z]-[a-z]/)
    expect(INBOX_CATEGORY_GROUPS).toContain(info!.group)
  })

  it('lists nothing the server does not write', () => {
    expect([...KNOWN_INBOX_CATEGORIES].sort()).toEqual(written)
  })

  it('the list route accepts every category', () => {
    expect([...INBOX_CATEGORIES].sort()).toEqual(written)
  })

  it('every category is in exactly one group, and every group has some', () => {
    const grouped = INBOX_CATEGORY_GROUPS.flatMap((g) => categoriesInGroup(g))
    expect(grouped.sort()).toEqual([...KNOWN_INBOX_CATEGORIES].sort())
    for (const g of INBOX_CATEGORY_GROUPS) expect(categoriesInGroup(g).length).toBeGreaterThan(0)
  })

  it('badges read group and kind, and an unknown key never shows', () => {
    expect(inboxCategoryBadge('quota-request')).toBe('Requests · Budget request')
    expect(inboxCategoryBadge('attribution-gap')).toBe('Data health · Device behind')
    expect(inboxCategoryBadge('untagged-backlog')).toBe('Data health · Usage not recorded')
    expect(inboxCategoryLabel('brand-new-thing')).toBe('Notice')
    expect(inboxCategoryGroup('brand-new-thing')).toBe('other')
  })
})
