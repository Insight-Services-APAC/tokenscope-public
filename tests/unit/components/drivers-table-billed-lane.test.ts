// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DriversTable from '../../../app/components/reporting/DriversTable.vue'
import type { BilledLaneMeta, DriverRow } from '../../../shared/reports/types'

function row(over: Partial<DriverRow> = {}): DriverRow {
  return {
    key: 'claude-opus-5',
    label: 'claude-opus-5',
    usd: 411.25,
    sharePct: 0.82,
    spendClass: 'billed',
    ...over,
  }
}

function billedLane(over: Partial<BilledLaneMeta> = {}): BilledLaneMeta {
  return {
    availability: 'present',
    billedUsd: 411.25,
    consumptionUsd: 0,
    arms: [],
    ...over,
  }
}

const mountTable = (props: Record<string, unknown>) =>
  mount(DriversTable, {
    props: { rows: [row()], headlineUsd: 411.25, denominatorLabel: 'region billed spend', ...props },
  })

describe('a billed row is a hard dollar', () => {
  it('renders unmuted, with no "not a charge" title and no badge', () => {
    const w = mountTable({})
    const cell = w.findAll('td').find((td) => td.text().includes('411.25'))!
    expect(cell.attributes('title')).toBeUndefined()
    expect(cell.classes()).not.toContain('italic')
    expect(cell.classes()).toContain('text-carbon-1')
    expect(w.text()).not.toContain('indicative')
    expect(w.text()).not.toContain('pooled')
  })

  it('still mutes every per-row informational class beside it', () => {
    const w = mountTable({
      rows: [row({ key: 'x', label: 'Pooled row', usd: 12.5, spendClass: 'pooled-usage' })],
      headlineUsd: 12.5,
    })
    const cell = w.findAll('td').find((td) => td.text().includes('12.50'))!
    expect(cell.attributes('title')).toBe('informational — not a charge')
    expect(cell.classes()).toContain('italic')
  })
})

describe('the `indicative` caveat is the CARD’s, once — never a pill per row', () => {
  const indicative = (over: Partial<DriverRow> = {}) =>
    row({ key: 'i', label: 'Atlas', usd: 12.5, spendClass: 'indicative', ...over })

  it('an indicative row carries no badge and is not muted', () => {
    const w = mountTable({ rows: [indicative()], headlineUsd: 12.5 })
    const cell = w.findAll('td').find((td) => td.text().includes('12.50'))!
    expect(cell.attributes('title')).toBeUndefined()
    expect(cell.classes()).not.toContain('italic')
    expect(w.findAll('[data-testid="drivers-indicative-note"]')).toHaveLength(1)
    expect(w.find('td').text()).not.toContain('indicative')
  })

  it('an all-indicative table says so of EVERY figure', () => {
    const w = mountTable({
      rows: [indicative(), indicative({ key: 'j', label: 'Borealis', usd: 7.5 })],
      headlineUsd: 20,
    })
    expect(w.find('[data-testid="drivers-indicative-note"]').text()).toBe(
      'Every figure here is usage valued at our rate card. It is not a charge.',
    )
  })

  it('a MIXED table qualifies only the unbadged rows', () => {
    const w = mountTable({
      rows: [indicative(), row({ key: 'p', label: 'Copilot', usd: 7.5, spendClass: 'pooled-usage' })],
      headlineUsd: 20,
    })
    expect(w.find('[data-testid="drivers-indicative-note"]').text()).toBe(
      'Rows with no badge are usage valued at our rate card. They are not a charge.',
    )
  })

  it('a table with NO indicative row makes no such statement', () => {
    const w = mountTable({})
    expect(w.find('[data-testid="drivers-indicative-note"]').exists()).toBe(false)
  })
})

describe('an empty billed lane says WHICH kind of empty', () => {
  it('`no-data-yet` is "not derived", never "$0 spent"', () => {
    const w = mountTable({
      rows: [],
      headlineUsd: 0,
      billedLane: billedLane({ availability: 'no-data-yet', billedUsd: 0 }),
    })
    const empty = w.find('[data-testid="drivers-empty"]').text()
    expect(empty).toContain('have not been derived')
    expect(empty).toContain('not the same as no spend')
  })

  it('`none-in-scope` IS a measured zero and says so differently', () => {
    const w = mountTable({
      rows: [],
      headlineUsd: 0,
      billedLane: billedLane({ availability: 'none-in-scope', billedUsd: 0 }),
    })
    expect(w.find('[data-testid="drivers-empty"]').text()).toBe(
      'No billed spend in this scope for this period.',
    )
  })

  it('an attributed axis keeps the lane-neutral copy', () => {
    const w = mountTable({ rows: [], headlineUsd: 0 })
    expect(w.find('[data-testid="drivers-empty"]').text()).toBe('No drivers in this lane.')
  })
})

describe('consumption is rendered BESIDE the billed total, never inside it', () => {
  const withCopilot = () =>
    mountTable({
      billedLane: billedLane({
        consumptionUsd: 913.4,
        arms: [
          {
            provider: 'anthropic',
            measure: 'billed',
            availability: 'present',
            totalUsd: 411.25,
            rows: [row()],
          },
          {
            provider: 'github',
            measure: 'consumption',
            availability: 'present',
            totalUsd: 913.4,
            rows: [
              row({
                key: 'copilot-cli',
                label: 'GitHub Copilot',
                usd: 913.4,
                spendClass: 'pooled-usage',
              }),
            ],
          },
        ],
      }),
    })

  it('gives the consumption arm its own block, total and reason', () => {
    const block = withCopilot().find('[data-testid="drivers-consumption-github"]')
    expect(block.exists()).toBe(true)
    expect(block.text()).toContain('913.40')
    expect(block.text()).toContain('not part of the billed total above')
    expect(block.text()).toContain('before the included allowance')
    expect(block.text()).toContain('pooled per Business Unit')
  })

  it('leaves the sum-back row footing to the BILLED total alone', () => {
    const foot = withCopilot().find('[data-testid="drivers-sumback"]')
    expect(foot.attributes('data-mismatch')).toBe('false')
    expect(foot.text()).toContain('411.25')
    expect(foot.text()).not.toContain('1,324.65')
  })

  it('renders no consumption block when every arm is billed', () => {
    const w = mountTable({
      billedLane: billedLane({
        arms: [
          {
            provider: 'anthropic',
            measure: 'billed',
            availability: 'present',
            totalUsd: 411.25,
            rows: [row()],
          },
        ],
      }),
    })
    expect(w.find('[data-testid="drivers-consumption-github"]').exists()).toBe(false)
  })
})

describe('the Top models caption states the lane it MEASURED', () => {
  it('says billed when the rows are billed, and attributed otherwise', async () => {
    const RegionalTopModels = (
      await import('../../../app/components/reporting/regional/RegionalTopModels.vue')
    ).default
    const stubs = { ChartRankedBar: true, ClientOnly: { template: '<div><slot /></div>' } }

    const billed = mount(RegionalTopModels, {
      props: { rows: [row()], lane: 'billed' },
      global: { stubs },
    })
    expect(billed.find('[data-testid="regional-top-models-lane"]').text()).toContain('billed lane')

    const attributed = mount(RegionalTopModels, {
      props: { rows: [row({ spendClass: 'indicative' })], lane: 'attributed' },
      global: { stubs },
    })
    const caption = attributed.find('[data-testid="regional-top-models-lane"]').text()
    expect(caption).toContain('attributed usage lane')
    expect(caption).not.toContain('billed')
  })
})

describe('the whole-company cards state the lane they measured', () => {
  const respond = (lane: 'attributed' | 'billed') => ({
    axis: 'model',
    headlineUsd: 411.25,
    rows: [row(lane === 'billed' ? {} : { spendClass: 'indicative' as const })],
    concentration: null as never,
    measureLanes: { rows: lane, headlineUsd: lane },
  })
  const stubs = { ChartRankedBar: true, ClientOnly: { template: '<div><slot /></div>' } }

  it('TopDriversCard names the billed denominator, never "company usage"', async () => {
    const TopDriversCard = (
      await import('../../../app/components/reporting/across/TopDriversCard.vue')
    ).default
    const billed = mount(TopDriversCard, {
      props: { drivers: respond('billed'), axis: 'model' },
      global: { stubs },
    })
    expect(billed.find('[data-testid="across-drivers-lane"]').text()).toContain('billed lane')
    expect(billed.text()).toContain('share of company billed spend')

    const attributed = mount(TopDriversCard, {
      props: { drivers: respond('attributed'), axis: 'model' },
      global: { stubs },
    })
    expect(attributed.text()).toContain('share of company usage')
    expect(attributed.text()).not.toContain('billed spend')
  })

  it('TopModelsCard names the lane its bars came from', async () => {
    const TopModelsCard = (
      await import('../../../app/components/reporting/across/TopModelsCard.vue')
    ).default
    const billed = mount(TopModelsCard, {
      props: { models: respond('billed') },
      global: { stubs },
    })
    expect(billed.find('[data-testid="across-top-models-lane"]').text()).toBe(
      'By billed spend, per the provider',
    )

    const attributed = mount(TopModelsCard, {
      props: { models: respond('attributed') },
      global: { stubs },
    })
    expect(attributed.find('[data-testid="across-top-models-lane"]').text()).toBe(
      'By attributed usage',
    )
  })
})

const ANTHROPIC_ONLY = {
  providers: ['anthropic'],
  gaps: [
    {
      provider: 'github',
      reason:
        'Copilot bills pooled per Business Unit, so it has no per-model charge — this figure is Anthropic’s alone. Break down by Practice to see the Copilot charge.',
    },
  ],
}
const BOTH_PROVIDERS = { providers: ['anthropic', 'github'], gaps: [] }

describe('a partial chargeback figure names its own scope', () => {
  const stubs = { ChartRankedBar: true, ClientOnly: { template: '<div><slot /></div>' } }
  const respond = (coverage?: unknown) => ({
    axis: 'model',
    headlineUsd: 411.25,
    rows: [row()],
    concentration: null as never,
    measureLanes: { rows: 'billed', headlineUsd: 'billed' },
    chargebackCoverage: coverage,
  })

  it('DriversTable renders the reason ABOVE the figures it qualifies', () => {
    const w = mountTable({ chargebackCoverage: ANTHROPIC_ONLY })
    const note = w.find('[data-testid="drivers-chargeback-gaps"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('pooled per Business Unit')
    expect(note.text()).toContain('Break down by Practice')
    expect(w.html().indexOf('drivers-chargeback-gaps')).toBeLessThan(
      w.html().indexOf('drivers-sumback'),
    )
  })

  it('DriversTable says which period the figures cover when the window was clipped at the floor', () => {
    const w = mountTable({ billedLane: billedLane({ detailFrom: '2026-02-01', detailNote: 'kept' }) })
    expect(w.find('[data-testid="drivers-detail-from"]').text()).toBe('Showing 2026-02-01 onward.')
  })

  it('DriversTable says the detail is retired, not "not derived", when the window is wholly below the floor', () => {
    const w = mountTable({ billedLane: billedLane({ detailFrom: '2026-02-01', detailNote: 'kept', detailRetired: true }) })
    expect(w.find('[data-testid="drivers-detail-from"]').text()).toContain('older than the detail kept')
    expect(w.find('[data-testid="drivers-detail-from"]').text()).not.toContain('onward')
  })

  it('DriversTable renders NO such note when the figure is complete', () => {
    expect(
      mountTable({ chargebackCoverage: BOTH_PROVIDERS })
        .find('[data-testid="drivers-chargeback-gaps"]')
        .exists(),
    ).toBe(false)
    expect(mountTable({}).find('[data-testid="drivers-chargeback-gaps"]').exists()).toBe(false)
  })

  it('TopDriversCard qualifies the company-wide label, and drops the qualifier when complete', async () => {
    const TopDriversCard = (
      await import('../../../app/components/reporting/across/TopDriversCard.vue')
    ).default
    const partial = mount(TopDriversCard, {
      props: { drivers: respond(ANTHROPIC_ONLY), axis: 'model' },
      global: { stubs },
    })
    expect(partial.text()).toContain('share of company billed spend — Anthropic only')
    expect(partial.find('[data-testid="across-drivers-lane"]').text()).toContain('Anthropic only')

    const complete = mount(TopDriversCard, {
      props: { drivers: respond(BOTH_PROVIDERS), axis: 'model' },
      global: { stubs },
    })
    expect(complete.text()).toContain('share of company billed spend')
    expect(complete.text()).not.toContain('Anthropic only')
  })

  it('TopModelsCard qualifies its caption and states the reason', async () => {
    const TopModelsCard = (
      await import('../../../app/components/reporting/across/TopModelsCard.vue')
    ).default
    const w = mount(TopModelsCard, {
      props: { models: respond(ANTHROPIC_ONLY) },
      global: { stubs },
    })
    expect(w.find('[data-testid="across-top-models-lane"]').text()).toContain('Anthropic only')
    expect(w.find('[data-testid="across-top-models-gaps"]').text()).toContain(
      'pooled per Business Unit',
    )
  })

  it('RegionalTopModels qualifies its caption and states the reason', async () => {
    const RegionalTopModels = (
      await import('../../../app/components/reporting/regional/RegionalTopModels.vue')
    ).default
    const w = mount(RegionalTopModels, {
      props: { rows: [row()], lane: 'billed', chargebackCoverage: ANTHROPIC_ONLY },
      global: { stubs },
    })
    expect(w.find('[data-testid="regional-top-models-lane"]').text()).toContain('Anthropic only')
    expect(w.find('[data-testid="regional-top-models-gaps"]').text()).toContain(
      'pooled per Business Unit',
    )

    const complete = mount(RegionalTopModels, {
      props: { rows: [row()], lane: 'billed', chargebackCoverage: BOTH_PROVIDERS },
      global: { stubs },
    })
    expect(complete.find('[data-testid="regional-top-models-lane"]').text()).not.toContain('only')
    expect(complete.find('[data-testid="regional-top-models-gaps"]').exists()).toBe(false)
  })
})

describe('the 13-month detail note (issue 699)', () => {
  const NOTE = 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.'

  it('shows the note when the window reached below the archive floor', () => {
    const w = mountTable({ billedLane: billedLane({ detailFrom: '2025-07-01', detailNote: NOTE }) })
    expect(w.find('[data-testid="drivers-detail-note"]').text()).toBe(NOTE)
  })

  it('shows the note, not "not derived yet", when nothing is left to show', () => {
    const w = mountTable({
      rows: [],
      headlineUsd: 0,
      billedLane: billedLane({ availability: 'no-data-yet', billedUsd: 0, detailFrom: '2025-07-01', detailNote: NOTE }),
    })
    expect(w.text()).not.toContain('have not been derived')
    expect(w.text()).toContain(NOTE)
  })

  it('shows no note for a window above the floor', () => {
    const w = mountTable({ billedLane: billedLane() })
    expect(w.find('[data-testid="drivers-detail-note"]').exists()).toBe(false)
  })
})
