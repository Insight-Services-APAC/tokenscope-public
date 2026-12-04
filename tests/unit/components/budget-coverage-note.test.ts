// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import BudgetCoverageNote from '../../../app/components/reporting/BudgetCoverageNote.vue'
import type { UsageBudgetCoverage } from '#shared/reports/types'
import { BU_LABEL, BU_LABEL_LOWER } from '#shared/reports/vocabulary'

const lowAdoption: UsageBudgetCoverage = {
  scopeLabel: 'APAC',
  totalUsd: 100_000,
  budgetedUsd: 5_000,
  taggedNoBudgetUsd: 20_000,
  untaggedUsd: 65_000,
  untaggableUsd: 10_000,
}

const mountNote = (coverage: UsageBudgetCoverage) =>
  mount(BudgetCoverageNote, { props: { coverage } })

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

describe('BudgetCoverageNote', () => {
  it('is never a bare percentage — the card carries BOTH amounts beside the share', () => {
    const w = mountNote(lowAdoption)
    expect(norm(w.find('[data-testid="budget-coverage-claim"]').text())).toContain('5%')
    expect(norm(w.text())).toContain('$5,000.00')
    expect(norm(w.text())).toContain('$100,000.00')
  })

  it('names the denominator and stops — no lane definition, no eyebrow', () => {
    const w = mountNote(lowAdoption)
    expect(norm(w.find('[data-testid="budget-coverage-claim"]').text())).toBe(
      '5% of usage in APAC is on a project with a budget',
    )
    expect(norm(w.find('[data-testid="budget-coverage-denominator"]').text())).toBe(
      'of $100,000.00 attributed usage this period',
    )
    const text = norm(w.text())
    expect(text).not.toContain('every dollar TokenScope attributed')
    expect(text).not.toContain('Not an invoice')
    expect(text).not.toContain('Budget coverage')
  })

  it('does NOT claim the denominator is all consumption — it names the money it cannot see', () => {
    const text = norm(mountNote(lowAdoption).text())
    expect(text).toContain('never matched to a teammate')
    expect(text).toContain('outside this total')
    expect(text).not.toContain('consumption TokenScope recorded in APAC')
  })

  it('names the scope the FIGURES came with, never one of its own (contract C11)', () => {
    const company = { ...lowAdoption, scopeLabel: 'the whole company' }
    expect(norm(mountNote(company).text())).toContain('the whole company')
    expect(norm(mountNote(company).text())).not.toContain('APAC')
  })

  it('renders a SUBTREE scope name as given — it does not widen it to a region', () => {
    const subtree = { ...lowAdoption, scopeLabel: 'Platform Engineering' }
    const text = norm(mountNote(subtree).text())
    expect(text).toContain('of usage in Platform Engineering is on a project with a budget')
    expect(text).not.toContain('APAC')
    expect(text).not.toContain('this region')
  })

  it('with NO resolved scope, names no scope at all — it does not fall back to one', () => {
    const unresolved: UsageBudgetCoverage = {
      scopeLabel: null,
      totalUsd: 0, budgetedUsd: 0, taggedNoBudgetUsd: 0, untaggedUsd: 0, untaggableUsd: 0,
    }
    const w = mountNote(unresolved)
    expect(w.find('[data-testid="budget-coverage-empty"]').exists()).toBe(false)
    const text = norm(w.find('[data-testid="budget-coverage-no-scope"]').text())
    expect(text).toContain('not placed in an org unit below your region')
    expect(text).toContain('no coverage to report')
    expect(norm(w.text())).not.toContain('%')
    expect(norm(w.text())).not.toContain('No attributed usage recorded in')
  })

  it('an unresolved scope never renders a claim, even if the figures are non-zero', () => {
    const nameless: UsageBudgetCoverage = {
      scopeLabel: null,
      totalUsd: 500, budgetedUsd: 100, taggedNoBudgetUsd: 400, untaggedUsd: 0, untaggableUsd: 0,
    }
    const w = mountNote(nameless)
    expect(w.find('[data-testid="budget-coverage-claim"]').exists()).toBe(false)
    expect(w.find('[data-testid="budget-coverage-no-scope"]').exists()).toBe(true)
    expect(norm(w.text())).not.toContain('$500.00')
  })

  it('prices every segment, including the covered one', () => {
    const outside = norm(mountNote(lowAdoption).find('[data-testid="budget-coverage-outside"]').text())
    expect(outside).toContain('on a budget $5,000.00')
    expect(outside).toContain('on a project with no budget $20,000.00')
    expect(outside).toContain('not on a project $65,000.00')
    expect(outside).toContain('cannot carry a project tag $10,000.00')
  })

  it('does NOT call structurally untaggable money untagged', () => {
    const untaggableOnly: UsageBudgetCoverage = {
      scopeLabel: 'APAC',
      totalUsd: 40, budgetedUsd: 0, taggedNoBudgetUsd: 0, untaggedUsd: 0, untaggableUsd: 40,
    }
    const outside = norm(mountNote(untaggableOnly).find('[data-testid="budget-coverage-outside"]').text())
    expect(outside).toContain('cannot carry a project tag $40.00')
    expect(outside).toContain('not on a project $0.00')
    expect(outside).not.toContain('untagged')
  })

  it('with no usage in scope, claims no share at all', () => {
    const empty: UsageBudgetCoverage = {
      scopeLabel: 'APAC',
      totalUsd: 0, budgetedUsd: 0, taggedNoBudgetUsd: 0, untaggedUsd: 0, untaggableUsd: 0,
    }
    const w = mountNote(empty)
    expect(w.find('[data-testid="budget-coverage-claim"]').exists()).toBe(false)
    expect(norm(w.text())).not.toContain('%')
    expect(norm(w.find('[data-testid="budget-coverage-empty"]').text())).toContain(
      'no coverage to report',
    )
  })

  it('draws all four segments even when three are empty', () => {
    const fullyCovered: UsageBudgetCoverage = {
      scopeLabel: 'APAC',
      totalUsd: 800, budgetedUsd: 800, taggedNoBudgetUsd: 0, untaggedUsd: 0, untaggableUsd: 0,
    }
    const w = mountNote(fullyCovered)
    expect(norm(w.find('[data-testid="budget-coverage-claim"]').text())).toContain('100%')
    expect(w.findAll('[data-testid="budget-coverage-bar"] > i')).toHaveLength(4)
    const outside = norm(w.find('[data-testid="budget-coverage-outside"]').text())
    expect(outside).toContain('on a budget $800.00')
    expect(outside).toContain('on a project with no budget $0.00')
  })

  it('a share SHORT of the whole never rounds up into a claim of totality', () => {
    const nearlyAll: UsageBudgetCoverage = {
      scopeLabel: 'APAC',
      totalUsd: 100_000, budgetedUsd: 99_600, taggedNoBudgetUsd: 400, untaggedUsd: 0, untaggableUsd: 0,
    }
    const w = mountNote(nearlyAll)
    const claim = norm(w.find('[data-testid="budget-coverage-claim"]').text())
    expect(claim).toContain('>99%')
    expect(claim).not.toContain('100%')
    expect(norm(w.find('[data-testid="budget-coverage-outside"]').text())).toContain(
      'on a project with no budget $400.00',
    )
  })

  const widthPct = (w: ReturnType<typeof mountNote>, key: string): number => {
    const style = w.find(`[data-testid="budget-coverage-seg-${key}"]`).attributes('style') ?? ''
    const m = /width:\s*([\d.]+)%/.exec(style)
    return m ? Number(m[1]) : Number.NaN
  }

  it('draws the four parts as shares of the total it names, footing to the whole', () => {
    const w = mountNote(lowAdoption)
    expect(widthPct(w, 'budgeted')).toBeCloseTo(5, 5)
    expect(widthPct(w, 'tagged-no-budget')).toBeCloseTo(20, 5)
    expect(widthPct(w, 'untagged')).toBeCloseTo(65, 5)
    expect(widthPct(w, 'untaggable')).toBeCloseTo(10, 5)
    const total = ['budgeted', 'tagged-no-budget', 'untagged', 'untaggable'].reduce(
      (a, k) => a + widthPct(w, k),
      0,
    )
    expect(total).toBeCloseTo(100, 5)
  })

  it('gives a non-zero part that rounds to nothing a visible hairline', () => {
    const sliver: UsageBudgetCoverage = {
      scopeLabel: 'APAC',
      totalUsd: 100_000, budgetedUsd: 99_988, taggedNoBudgetUsd: 12, untaggedUsd: 0, untaggableUsd: 0,
    }
    const w = mountNote(sliver)
    expect(widthPct(w, 'tagged-no-budget')).toBeGreaterThan(0.1)
    expect(widthPct(w, 'untagged')).toBe(0)
    expect(norm(w.find('[data-testid="budget-coverage-outside"]').text())).toContain(
      'on a project with no budget $12.00',
    )
  })

  it('states the consequence of the money it CANNOT show, in one line', () => {
    const line = norm(mountNote(lowAdoption).find('[data-testid="budget-coverage-unmatched"]').text())
    expect(line).toBe(
      `Provider spend never matched to a teammate is outside this total, so it reaches no ${BU_LABEL_LOWER}.`,
    )
  })

  it('draws no bar at all when there is nothing to take a share of', () => {
    const empty: UsageBudgetCoverage = {
      scopeLabel: 'APAC',
      totalUsd: 0, budgetedUsd: 0, taggedNoBudgetUsd: 0, untaggedUsd: 0, untaggableUsd: 0,
    }
    expect(mountNote(empty).find('[data-testid="budget-coverage-bar"]').exists()).toBe(false)
    const nameless: UsageBudgetCoverage = { ...lowAdoption, scopeLabel: null }
    expect(mountNote(nameless).find('[data-testid="budget-coverage-bar"]').exists()).toBe(false)
  })

  it('a tiny non-zero share reads "<1%", never a rounded-away 0%', () => {
    const sliver: UsageBudgetCoverage = {
      scopeLabel: 'APAC',
      totalUsd: 100_000, budgetedUsd: 400, taggedNoBudgetUsd: 0, untaggedUsd: 99_600, untaggableUsd: 0,
    }
    const claim = norm(mountNote(sliver).find('[data-testid="budget-coverage-claim"]').text())
    expect(claim).toContain('<1%')
    expect(claim).not.toContain(' 0%')
  })

  it('on Business Unit scope never shows a $0.00 not-on-a-project figure: it says untagged work is in no unit until tagged (issue 961)', () => {
    const unit: UsageBudgetCoverage = { ...lowAdoption, scopeLabel: 'CTO', untaggedUsd: 0, untaggedOutsideScope: true }
    const outside = norm(mountNote(unit).find('[data-testid="budget-coverage-outside"]').text())
    expect(outside).toContain(`not on a project: in no ${BU_LABEL} until it is tagged`)
    expect(outside).not.toMatch(/not on a project \$0\.00/)
    expect(norm(mountNote(lowAdoption).text())).toContain('not on a project $65,000.00')
  })
})
