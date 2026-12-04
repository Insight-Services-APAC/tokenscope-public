// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DriversTable from '../../../app/components/reporting/DriversTable.vue'
import type { DriverRow } from '#shared/reports/types'

const AXES = [
  { value: 'teammate', label: 'By teammate' },
  { value: 'model', label: 'By model' },
]

function rows(): DriverRow[] {
  return [
    { key: 'a', label: 'Ada', usd: 60, sharePct: 0.6, spendClass: 'estimated' },
    { key: 'b', label: 'Grace', usd: 40, sharePct: 0.4, spendClass: 'estimated' },
  ]
}

function mountTable(overrides = {}) {
  return mount(DriversTable, {
    props: {
      rows: rows(),
      headlineUsd: 100,
      axis: 'teammate',
      axisOptions: AXES,
      denominatorLabel: 'region usage',
      ...overrides,
    },
  })
}

describe('DriversTable sum-back check row', () => {
  it('reconciles (not red) when Σ(rows) equals the headline', () => {
    const w = mountTable({ headlineUsd: 100 })
    const sumback = w.find('[data-testid="drivers-sumback"]')
    expect(sumback.attributes('data-mismatch')).toBe('false')
    expect(sumback.classes()).not.toContain('text-rag-red')
    expect(sumback.text()).toContain('reconciles to headline')
  })

  it('goes RED when Σ(rows) ≠ the headline', () => {
    const w = mountTable({ headlineUsd: 90 })
    const sumback = w.find('[data-testid="drivers-sumback"]')
    expect(sumback.attributes('data-mismatch')).toBe('true')
    expect(sumback.classes()).toContain('text-rag-red')
    expect(sumback.text()).toContain('does not reconcile')
  })
})

describe('DriversTable pooled-usage footer', () => {
  it('is absent when no pooled-usage row and no pooledFooter', () => {
    const w = mountTable()
    expect(w.find('[data-testid="drivers-pooled-footer"]').exists()).toBe(false)
  })

  it('is FORCED with the exact copy on any pooled-usage row', () => {
    const pooled: DriverRow[] = [
      { key: 'a', label: 'Ada', usd: 60, sharePct: 0.6, spendClass: 'pooled-usage' },
      { key: 'b', label: 'Grace', usd: 40, sharePct: 0.4, spendClass: 'estimated' },
    ]
    const w = mountTable({ rows: pooled })
    const footer = w.find('[data-testid="drivers-pooled-footer"]')
    expect(footer.exists()).toBe(true)
    expect(footer.text()).toBe('per-seat share is informational — billing is pooled')
  })

  it('renders pooledFooter override when supplied and no pooled row', () => {
    const w = mountTable({ pooledFooter: 'chargeable only' })
    expect(w.find('[data-testid="drivers-pooled-footer"]').text()).toBe('chargeable only')
  })
})

describe('DriversTable estimated spend-class treatment', () => {
  it('mutes + badges estimated rows (advisory, not a billed charge — shared/reports/types)', () => {
    const w = mountTable()
    const informational = w.findAll('td[title="informational — not a charge"]')
    expect(informational.length).toBe(2)
    for (const c of informational) {
      expect(c.classes()).toContain('italic')
      expect(c.classes()).toContain('text-carbon-3')
    }
    expect(w.find('tbody').text()).toContain('estimated')
  })

  it('does NOT force the pooled footer for estimated rows (only pooled-usage does)', () => {
    const w = mountTable()
    expect(w.find('[data-testid="drivers-pooled-footer"]').exists()).toBe(false)
  })
})

describe('DriversTable emits', () => {
  it('emits drill only for a row the caller declares an ACTION', async () => {
    const w = mountTable({ drillable: () => ({ kind: 'action' as const }) })
    await w.findAll('[data-testid="drivers-drill"]')[0]!.trigger('click')
    expect(w.emitted('drill')?.[0]?.[0]).toMatchObject({ key: 'a', label: 'Ada' })
  })

  it('with NO drillable prop every row is plain text — no button, no link', () => {
    const w = mountTable()
    expect(w.find('[data-testid="drivers-drill"]').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-drill-link"]').exists()).toBe(false)
    expect(w.findAll('[data-testid="drivers-plain"]').length).toBe(2)
    expect(w.emitted('drill')).toBeUndefined()
  })

  it('emits update:axis when a pivot chip is pressed', async () => {
    const w = mountTable()
    await w.find('[data-testid="drivers-axis-model"]').trigger('click')
    expect(w.emitted('update:axis')?.[0]).toEqual(['model'])
  })

  it('renders one chip per axis, with the active one pressed and no <select>', () => {
    const w = mountTable()
    const chips = w.findAll('[data-testid="drivers-axis"] button')
    expect(chips.map((c) => c.text())).toEqual(['By teammate', 'By model'])
    expect(w.find('[data-testid="drivers-axis"] select').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-axis-teammate"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="drivers-axis-model"]').attributes('aria-pressed')).toBe('false')
  })

  it('re-pressing the ACTIVE chip emits nothing', () => {
    const w = mountTable()
    w.find('[data-testid="drivers-axis-teammate"]').trigger('click')
    expect(w.emitted('update:axis')).toBeUndefined()
  })
})

describe('DriversTable surface mix column', () => {
  function rowsWithBreakdown(): DriverRow[] {
    return [
      {
        key: 'a',
        label: 'Ada',
        usd: 60,
        sharePct: 0.6,
        spendClass: 'indicative',
        surfaceBreakdown: [
          { lane: 'claude', label: 'Claude Code', usd: 40 },
          { lane: 'copilot', label: 'Copilot', usd: 20 },
        ],
      },
      { key: 'b', label: 'Grace', usd: 40, sharePct: 0.4, spendClass: 'indicative' },
    ]
  }

  it('is ABSENT when no row carries a surfaceBreakdown (practice/model axes, unchanged layout)', () => {
    const w = mountTable()
    expect(w.text()).not.toContain('Surface mix')
    const sumbackFirstCell = w.find('[data-testid="drivers-sumback"] td')
    expect(sumbackFirstCell.attributes('colspan')).toBe('2')
  })

  it('renders a per-lane stacked indicator whose segments sum to the row usd, with a muted placeholder for rows without one', () => {
    const w = mountTable({ rows: rowsWithBreakdown() })
    expect(w.text()).toContain('Surface mix')
    const adaMix = w.find('[data-testid="drivers-surface-mix-a"]')
    expect(adaMix.exists()).toBe(true)
    expect(adaMix.attributes('aria-label')).toContain('Claude Code')
    expect(adaMix.attributes('aria-label')).toContain('Copilot')
    expect(adaMix.findAll('div[title]')).toHaveLength(2)
    expect(w.find('[data-testid="drivers-surface-mix-b"]').exists()).toBe(false)
  })

  it('shows the shared LaneLegend above the table when any row has a breakdown', () => {
    const w = mountTable({ rows: rowsWithBreakdown() })
    expect(w.find('[data-testid="lane-legend"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-legend-claude"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-legend-copilot"]').exists()).toBe(true)
  })
})

describe('DriversTable usage provenance tooltip', () => {
  it('a single-provenance row names it plainly', () => {
    const single: DriverRow[] = [
      {
        key: 'a',
        label: 'Ada',
        usd: 40,
        sharePct: 1,
        spendClass: 'indicative',
        provenanceBreakdown: [{ provenance: 'otel-emitted', usd: 40 }],
      },
    ]
    const w = mountTable({ rows: single, headlineUsd: 40 })
    const btn = w.find('[data-testid="drivers-plain"]')
    expect(btn.attributes('title')).toContain('OTel-emitted')
  })

  it('a BLENDED row (requirement 4 — "a blended row may carry per-provenance breakdown") states the split', () => {
    const blended: DriverRow[] = [
      {
        key: 'a',
        label: 'Ada',
        usd: 48,
        sharePct: 1,
        spendClass: 'indicative',
        provenanceBreakdown: [
          { provenance: 'otel-emitted', usd: 40 },
          { provenance: 'provider-usage', usd: 8 },
        ],
      },
    ]
    const w = mountTable({ rows: blended, headlineUsd: 48 })
    const btn = w.find('[data-testid="drivers-plain"]')
    expect(btn.attributes('title')).toContain('blended')
    expect(btn.attributes('title')).toContain('OTel-emitted')
    expect(btn.attributes('title')).toContain('provider usage')
  })

  it('a row with no provenanceBreakdown carries no tooltip (region/practice axes, unaffected)', () => {
    const w = mountTable()
    const btn = w.find('[data-testid="drivers-plain"]')
    expect(btn.attributes('title')).toBeUndefined()
  })
})

describe('DriversTable against-budget column', () => {
  function budgetRows(): DriverRow[] {
    return [
      { key: 'p1', label: 'Apollo', usd: 5240.88, sharePct: 0.7, spendClass: 'indicative', budgetUsd: 6024 },
      { key: 'p2', label: 'Borealis', usd: 2246.09, sharePct: 0.3, spendClass: 'indicative', budgetUsd: null },
    ]
  }

  const headers = (w: ReturnType<typeof mountTable>) =>
    w.findAll('thead th').map((th) => th.text())

  it('is ABSENT on an axis with no budget concept — the % column stands in its place', () => {
    const w = mountTable()
    expect(w.text()).not.toContain('Against budget')
    expect(headers(w).at(-1)).toBe('%')
    expect(w.find('[data-testid="drivers-budget-a"]').exists()).toBe(false)
  })

  it('renders CONSUMPTION against the row’s own budget, not a share of the scope', () => {
    const w = mountTable({ rows: budgetRows(), headlineUsd: 7486.97 })
    expect(w.find('thead').text()).toContain('Against budget')
    const apollo = w.find('[data-testid="drivers-budget-p1"]').text().replace(/\s+/g, ' ')
    expect(apollo).toContain('87%')
    expect(apollo).toContain('$6,024.00')
    expect(headers(w).at(-1)).toBe('Against budget')
    expect(headers(w)).not.toContain('%')
  })

  it('says "no budget set" for a null allocation — never 0% and never $0', () => {
    const w = mountTable({ rows: budgetRows(), headlineUsd: 7486.97 })
    const cell = w.find('[data-testid="drivers-budget-p2"]')
    expect(cell.text()).toContain('no budget set')
    expect(cell.text()).not.toContain('%')
    expect(cell.text()).not.toContain('$0')
  })

  it('a ZERO allocation reads as no budget, never as an infinite consumption', () => {
    const w = mountTable({
      rows: [{ key: 'z', label: 'Zed', usd: 40, sharePct: 1, spendClass: 'indicative', budgetUsd: 0 }],
      headlineUsd: 40,
    })
    const cell = w.find('[data-testid="drivers-budget-z"]').text()
    expect(cell).toContain('no budget set')
    expect(cell).not.toContain('Infinity')
    expect(cell).not.toContain('NaN')
  })

  it('the column appears even when EVERY row is unbudgeted — that is the finding', () => {
    const w = mountTable({
      rows: [
        { key: 'p1', label: 'Apollo', usd: 60, sharePct: 0.6, spendClass: 'indicative', budgetUsd: null },
        { key: 'p2', label: 'Borealis', usd: 40, sharePct: 0.4, spendClass: 'indicative', budgetUsd: null },
      ],
    })
    expect(w.find('thead').text()).toContain('Against budget')
    expect(w.find('[data-testid="drivers-budget-p1"]').text()).toContain('no budget set')
  })
})

describe('DriversTable model-tier column (the fetchTierExposure seam)', () => {
  function tierRows(): DriverRow[] {
    return [
      {
        key: 'vm',
        label: 'ada.lovelace',
        usd: 100,
        sharePct: 0.625,
        spendClass: 'indicative',
        tierBreakdown: [
          { band: 'frontier', label: 'Frontier', usd: 81 },
          { band: 'workhorse', label: 'Mid', usd: 14 },
          { band: 'lightweight', label: 'Economy', usd: 5 },
        ],
      },
      { key: 'ah', label: 'Ahmed', usd: 60, sharePct: 0.375, spendClass: 'indicative' },
    ]
  }

  it('is ABSENT until the banding primitive populates it — absence is "not available"', () => {
    const w = mountTable()
    expect(w.text()).not.toContain('Model tier')
    expect(w.find('[data-testid="drivers-tier-legend"]').exists()).toBe(false)
  })

  it('renders a per-band stacked indicator when a row carries tierBreakdown', () => {
    const w = mountTable({ rows: tierRows(), headlineUsd: 160 })
    expect(w.find('thead').text()).toContain('Model tier')
    const mix = w.find('[data-testid="drivers-tier-mix-vm"]')
    expect(mix.exists()).toBe(true)
    expect(mix.findAll('div[title]')).toHaveLength(3)
    expect(mix.attributes('aria-label')).toContain('Frontier')
    expect(mix.attributes('aria-label')).toContain('Economy')
    expect(w.find('[data-testid="drivers-tier-mix-ah"]').exists()).toBe(false)
  })

  it('legends the bands in the shared cost order, never the order the data arrived in', () => {
    const w = mountTable({
      rows: [
        {
          key: 'x',
          label: 'X',
          usd: 100,
          sharePct: 1,
          spendClass: 'indicative',
          tierBreakdown: [
            { band: 'lightweight', label: 'Economy', usd: 50 },
            { band: 'frontier', label: 'Frontier', usd: 50 },
          ],
        },
      ],
      headlineUsd: 100,
    })
    const legend = w.find('[data-testid="drivers-tier-legend"]')
    expect(legend.exists()).toBe(true)
    const order = legend.findAll('[role="listitem"]').map((e) => e.text())
    expect(order).toEqual(['Frontier', 'Economy'])
  })

  it('the sum-back row still spans every non-numeric column with the mix present', () => {
    const w = mountTable({ rows: tierRows(), headlineUsd: 160 })
    expect(w.find('[data-testid="drivers-sumback"] td').attributes('colspan')).toBe('3')
    const headerCells = w.findAll('thead th').length
    const sumbackCells = w.findAll('[data-testid="drivers-sumback"] td')
    const spanned = sumbackCells.reduce((a, c) => a + Number(c.attributes('colspan') ?? 1), 0)
    expect(spanned).toBe(headerCells)
  })
})

describe('DriversTable with no axis options', () => {
  it('renders no pivot control at all', () => {
    const w = mountTable({ axisOptions: [] })
    expect(w.find('[data-testid="drivers-axis"]').exists()).toBe(false)
    expect(w.text()).not.toContain('Break down by')
    expect(w.find('[data-testid="drivers-sumback"]').attributes('data-mismatch')).toBe('false')
    expect(w.find('tbody').text()).toContain('Ada')
  })
})

describe('DriversTable names every column', () => {
  const headers = (w: ReturnType<typeof mountTable>) =>
    w.findAll('thead th').map((th) => th.text())

  it('heads the label column with the ACTIVE axis’s own word', () => {
    expect(headers(mountTable()).at(0)).toBe('By teammate')
    expect(headers(mountTable({ axis: 'model' })).at(0)).toBe('By model')
  })

  it('falls back to the caller’s word when there is no axis to name it', () => {
    expect(headers(mountTable({ axisOptions: [], axis: '' })).at(0)).toBe('Driver')
    expect(
      headers(mountTable({ axisOptions: [], axis: '', labelColumnLabel: 'Budget' })).at(0),
    ).toBe('Budget')
  })

  it('heads the value column with the CALLER’s period word, never a hardcoded month', () => {
    expect(headers(mountTable()).at(-2)).toBe('Spend')
    expect(headers(mountTable({ valueColumnLabel: 'July 2026' })).at(-2)).toBe('July 2026')
  })

  it('names the magnitude bar column and renders one bar per row', () => {
    const w = mountTable()
    expect(headers(w)).toContain('Share of spend')
    expect(w.find('[data-testid="drivers-bar-a"] span').attributes('style')).toContain('width: 100.0%')
    expect(w.find('[data-testid="drivers-bar-b"] span').attributes('style')).toContain('width: 66.7%')
    expect(w.find('[data-testid="drivers-bar-a"]').attributes('aria-label')).toBe(
      'Ada: 60% of region usage',
    )
  })

  it('renders a zero-width bar rather than NaN when nothing has spend', () => {
    const w = mountTable({
      rows: [{ key: 'z', label: 'Zed', usd: 0, sharePct: 0, spendClass: 'estimated' as const }],
      headlineUsd: 0,
    })
    expect(w.find('[data-testid="drivers-bar-z"] span').attributes('style')).toContain('width: 0%')
    expect(w.html()).not.toContain('NaN')
  })
})

describe('DriversTable distinguishes "no budget set" from "no budget to set"', () => {
  const mixed = () =>
    mountTable({
      rows: [
        { key: 'p1', label: 'Apollo', usd: 60, sharePct: 0.4, spendClass: 'indicative' as const, budgetUsd: 100 },
        { key: 'p2', label: 'Borealis', usd: 30, sharePct: 0.2, spendClass: 'indicative' as const, budgetUsd: null },
        { key: '__null_project', label: 'Untagged', usd: 60, sharePct: 0.4, spendClass: 'indicative' as const },
      ],
      headlineUsd: 150,
    })

  it('an unset allocation says "no budget set"', () => {
    expect(mixed().find('[data-testid="drivers-budget-p2"]').text()).toContain('no budget set')
  })

  it('a row with NO budget concept says neither "no budget set" nor a percentage', () => {
    const cell = mixed().find('[data-testid="drivers-budget-__null_project"]')
    expect(cell.text()).not.toContain('no budget set')
    expect(cell.text()).not.toContain('%')
    expect(cell.text()).toContain('—')
  })
})

describe('DriversTable marks the assigned part of a project row', () => {
  const projectRows = (): DriverRow[] => [
    {
      key: 'p1', label: 'Q3 Results Briefing', usd: 200, sharePct: 0.8, spendClass: 'indicative',
      assignedUsd: 150, assignedPeople: 227, assignedOtherUnitPeople: 12,
    },
    { key: 'p2', label: 'Board updates', usd: 50, sharePct: 0.2, spendClass: 'indicative' },
    {
      key: 'p3', label: 'One helper', usd: 10, sharePct: 0.04, spendClass: 'indicative',
      assignedUsd: 10, assignedPeople: 1, assignedOtherUnitPeople: 0,
    },
  ]
  const table = () => mountTable({ rows: projectRows(), headlineUsd: 260, axisOptions: [], axis: '' })

  it('says how much was assigned, from how many people, and how many sit in other units', () => {
    const note = table().find('[data-testid="drivers-assigned-p1"]').text().replace(/\s+/g, ' ')
    expect(note).toBe('$150.00 assigned by a manager, 227 people; includes 12 people from other units')
  })

  it('one person is "1 person", and nobody from elsewhere adds no second clause', () => {
    const note = table().find('[data-testid="drivers-assigned-p3"]').text().replace(/\s+/g, ' ')
    expect(note).toBe('$10.00 assigned by a manager, 1 person')
  })

  it('draws the assigned part as the end of the row\'s own bar, as a share of that row', () => {
    const w = table()
    expect(w.find('[data-testid="drivers-bar-p1"] span').attributes('style')).toContain('width: 100.0%')
    expect(w.find('[data-testid="drivers-bar-assigned-p1"]').attributes('style')).toContain('width: 75.0%')
    expect(w.find('[data-testid="drivers-bar-assigned-p3"]').attributes('style')).toContain('width: 100.0%')
  })

  it('a row with nothing assigned carries no mark, and no row without the fields changes', () => {
    const w = table()
    expect(w.find('[data-testid="drivers-assigned-p2"]').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-bar-assigned-p2"]').exists()).toBe(false)
    expect(mountTable().html()).not.toContain('assigned by a manager')
  })

  it('the row keeps the project\'s full amount: the assigned part is inside it, not beside it', () => {
    const w = table()
    expect(w.text()).toContain('$200.00')
    expect(w.text()).not.toContain('$350.00')
    expect(w.text()).not.toContain('$50.00 assigned')
  })
})
