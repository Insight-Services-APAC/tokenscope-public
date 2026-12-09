// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { narrowBudgetEndingItem } from '../../../server/inbox/narrow-lines'

const A = '9a1e0000-0000-4000-8000-0000000000a1'
const B = '9a1e0000-0000-4000-8000-0000000000b1'
const C = '9a1e0000-0000-4000-8000-0000000000c1'
const line = (id: string, name: string) => ({ conditionId: id, facts: { projectId: id, projectName: name, line: name + ' ends', lastBudgetDay: '2027-01-19', relatedEntityKind: 'project', relatedEntityId: id } })
const item = (ids: [string, string][]) => ({
  category: 'budget-ending',
  subject: '3 of your projects have a budget that ends with nothing after it',
  body: { module: true, lines: ids.map(([id, n]) => line(id, n)), legacy_lines: [] },
  related_entity_kind: null,
  related_entity_id: null,
})

describe('the lines of a shared budget-ending item', () => {
  it('keeps only the projects the reader manages now, and the title counts them', () => {
    const out = narrowBudgetEndingItem(item([[A, 'Alpha'], [B, 'Beta'], [C, 'Gamma']]), new Set([A, B]))
    expect((out.body as { lines: unknown[] }).lines).toHaveLength(2)
    expect(out.subject).toBe('2 of your projects have a budget that ends with nothing after it')
    expect(out.related_entity_id).toBeNull()
    expect(JSON.stringify(out)).not.toContain('Gamma')
  })

  it('one line left makes it that line own item, with its link and facts at the top', () => {
    const out = narrowBudgetEndingItem(item([[A, 'Alpha'], [B, 'Beta']]), new Set([B]))
    expect(out.subject).toBe('Beta ends')
    expect(out.related_entity_id).toBe(B)
    expect((out.body as { projectName: string }).projectName).toBe('Beta')
    expect(JSON.stringify(out)).not.toContain('Alpha')
  })

  it('leaves an item whose lines are all the reader own, and every other kind, as it is', () => {
    const all = item([[A, 'Alpha'], [B, 'Beta']])
    expect(narrowBudgetEndingItem(all, new Set([A, B]))).toBe(all)
    const other = { ...all, category: 'over-budget' }
    expect(narrowBudgetEndingItem(other, new Set())).toBe(other)
  })
})
