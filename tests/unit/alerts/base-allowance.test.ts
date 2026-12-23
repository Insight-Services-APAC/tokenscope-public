import { describe, it, expect } from 'vitest'
import { drawerCopy, primaryAction } from '../../../app/components/inbox/drawer-copy'

describe('base allowance: the inbox item', () => {
  const body = {
    month: '2026-12', openUsd: 120, unallocatedUsd: 170, allowanceUsd: 100,
    steps: ['default-project', 'ask-assignment', 'tag-items'],
  }
  const targets = { category: 'base-allowance', target_allocation_id: null, target_project_code: null }
  const copy = (b: Record<string, unknown> = body) => drawerCopy({ category: 'base-allowance', body: b }, 'UTC')!

  it('says what still needs a project against the allowance, and that the rest needs nothing', () => {
    expect(copy().sections[0]!.text).toBe(
      '$120.00 of your usage in December 2026 still needs a project. Your base allowance is $100.00. You used $170.00 on no project in all; the rest needs nothing from you.',
    )
    expect(copy({ ...body, unallocatedUsd: 120 }).sections[0]!.text).not.toContain('the rest needs nothing')
  })

  it('says nothing is blocked and when it leaves, with no 80% line', () => {
    const means = copy().sections[1]!.text!
    expect(means).toContain('never blocks')
    expect(means).toContain('at the allowance or below')
    expect(JSON.stringify(copy())).not.toContain('80%')
  })

  it('gives the first two steps in order and tagging last, each as its own line', () => {
    expect(copy().sections[2]!.steps!.map((s) => s.text)).toEqual([
      'First, choose a default project for the tools you use.',
      'Then ask your manager to assign your usage to a project.',
      'Last, tag what is left in the worklist, or say it is not for a project.',
    ])
  })

  it('the button is the first step that has a page, the link the next', () => {
    expect(primaryAction({ ...targets, body })).toEqual({ label: 'Choose it on My usage', to: '/usage#default-project' })
    expect(copy().link).toEqual({ label: 'Tag in the worklist', to: '/#worklist' })
  })

  it('names no worklist when nothing waits in it, and the button is the first step with a page', () => {
    const b = { ...body, steps: ['ask-assignment', 'ask-to-be-added'] }
    expect(JSON.stringify(copy(b).sections[2])).not.toContain('worklist')
    expect(primaryAction({ ...targets, body: b })).toEqual({ label: 'Open My projects', to: '/projects' })
    expect(copy(b).link).toBeUndefined()
  })

  it('an item written before the steps existed still reads true and offers the worklist', () => {
    const old = { month: '2026-12', unallocatedUsd: 85, allowanceUsd: 100, over: false }
    expect(copy(old).sections[0]!.text).toBe('You used $85.00 on no project in December 2026. Your base allowance is $100.00.')
    expect(copy(old).sections[2]!.steps).toHaveLength(1)
    expect(primaryAction({ ...targets, body: old })).toEqual({ label: 'Tag in the worklist', to: '/#worklist' })
    expect(primaryAction(targets)).toEqual({ label: 'Tag in the worklist', to: '/#worklist' })
    expect(copy(old).link).toBeUndefined()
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
