import { describe, it, expect } from 'vitest'
import { allowanceLine, allowanceState } from '../../../server/alerts/base-allowance'
import { drawerCopy, primaryAction } from '../../../app/components/inbox/drawer-copy'

describe('base allowance: the comparison Home uses', () => {
  it('is under below 80%, near from 80% up to and including the allowance, over only above it', () => {
    expect(allowanceState(79.99, 100)).toBe('under')
    expect(allowanceState(80, 100)).toBe('near')
    expect(allowanceState(100, 100)).toBe('near')
    expect(allowanceState(100.01, 100)).toBe('over')
  })

  it('judges whole cents, so 80% of an odd allowance is not lost to float error', () => {
    expect(allowanceState(26.67, 33.33)).toBe('near')
    expect(allowanceState(26.66, 33.33)).toBe('under')
    expect(allowanceState(0.1 + 0.2 + 79.7, 100)).toBe('near')
  })

  it('never alerts when no allowance is set', () => {
    expect(allowanceState(500, 0)).toBe('under')
  })

  it('says "tag it to a project" and that nothing is blocked, at both stages', () => {
    const near = allowanceLine('near', 85, 100)
    const over = allowanceLine('over', 120, 100)
    expect(near).toContain('85% of the $100.00 base allowance')
    expect(over).toContain('$120.00 this month, over the $100.00 base allowance')
    for (const l of [near, over]) {
      expect(l).toContain('tag it to a project')
      expect(l).toContain('Nothing is blocked')
      expect(l).not.toContain('—')
    }
  })
})

describe('base allowance: the inbox item', () => {
  const body = { month: '2026-12', unallocatedUsd: 85, allowanceUsd: 100, over: false }
  it('offers both actions and changes its wording past 100%', () => {
    const near = drawerCopy({ category: 'base-allowance', body }, 'UTC')!
    const over = drawerCopy({ category: 'base-allowance', body: { ...body, unallocatedUsd: 120, over: true } }, 'UTC')!
    expect(near.sections[0]!.text).toContain('close to')
    expect(over.sections[0]!.text).toContain('has passed')
    expect(near.sections[2]!.text).toContain('Tag the work to the project')
    expect(near.sections[2]!.text).toContain('ask for a project budget')
    expect(primaryAction({ category: 'base-allowance', target_allocation_id: null, target_project_code: null })).toEqual({ label: 'Tag in the worklist', to: '/#worklist' })
    expect(near.link).toEqual({ label: 'Open My projects', to: '/projects' })
  })
})

describe('added-to-project notice copy', () => {
  it('names who added the person and links to the project, and drops an unsafe link', () => {
    const c = drawerCopy({ category: 'added-to-project', body: { projectName: 'Apollo', addedByName: 'Sam Lee', href: '/projects/APO-1' } }, 'UTC')!
    expect(c.sections[0]!.text).toBe('Sam Lee added you to the project Apollo.')
    expect(c.link).toEqual({ label: 'Open the project', to: '/projects/APO-1' })
    expect(drawerCopy({ category: 'added-to-project', body: { projectName: 'Apollo', href: '//evil.example' } }, 'UTC')!.link).toBeUndefined()
  })
})
