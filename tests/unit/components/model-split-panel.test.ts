// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { mergeByModelLabel } from '../../../app/composables/useModelDisplay'
import ModelSplitPanel from '../../../app/components/reporting/ModelSplitPanel.vue'
import TopModelsCard from '../../../app/components/reporting/across/TopModelsCard.vue'
import RegionalTopModels from '../../../app/components/reporting/regional/RegionalTopModels.vue'
import {
  BILLED_NO_MODEL_KEY,
  BILLED_NO_MODEL_LABEL,
  MODEL_GAP_REASON_LABELS,
  UNATTRIBUTED_MODEL_KEY,
  modelBucketNote,
  modelDriverKey,
} from '../../../shared/reports/model-attribution'
import type { BilledLaneMeta, DriverRow } from '../../../shared/reports/types'

const RankedStub = {
  name: 'ChartRankedBar',
  props: ['rows', 'topN', 'valueFormat'],
  template: '<div data-testid="ranked-stub">{{ rows.map(r => r.label).join("|") }}</div>',
}

function row(over: Partial<DriverRow> = {}): DriverRow {
  return { key: 'claude-opus-5', label: 'claude-opus-5', usd: 60, sharePct: 0.6, spendClass: 'billed', ...over }
}

function remainder(
  reason: string,
  usd: number,
  provenance: 'api-reconciled' | 'provider-usage' = 'api-reconciled',
): DriverRow {
  return row({
    key: modelDriverKey(null, provenance, reason),
    label: MODEL_GAP_REASON_LABELS[reason as keyof typeof MODEL_GAP_REASON_LABELS] ?? 'Not split by model',
    usd,
    sharePct: 0,
    gap_reason: reason,
  })
}

function billedLane(over: Partial<BilledLaneMeta> = {}): BilledLaneMeta {
  return { availability: 'present', billedUsd: 100, consumptionUsd: 0, arms: [], ...over }
}

const mountPanel = (props: Record<string, unknown> = {}) =>
  mount(ModelSplitPanel, {
    props: { rows: [row()], denominatorUsd: 100, lane: 'billed', ...props },
    global: { stubs: { ChartRankedBar: RankedStub } },
  })

type AnyWrapper = ReturnType<typeof mountPanel>

const rankedLabels = (w: AnyWrapper): string[] => {
  const stub = w.findComponent(RankedStub)
  return stub.exists() ? (stub.props('rows') as { label: string }[]).map((r) => r.label) : []
}

const expectZeroCategoryRows = (w: AnyWrapper) => {
  expect(w.find('[data-testid="model-split-structural"]').exists()).toBe(false)
  expect(w.find('[data-testid="model-split-not-carried"]').exists()).toBe(false)
  expect(w.find('[data-testid="model-split-flag"]').exists()).toBe(false)
  expect(w.html()).not.toContain('model-split-row-')
}

describe('a remainder is never a bar in the ranking', () => {
  it('keeps the biggest remainder out of the chart entirely — and off the card as a row', () => {
    const w = mountPanel({
      rows: [
        row({ key: BILLED_NO_MODEL_KEY, label: BILLED_NO_MODEL_LABEL, usd: 900, sharePct: 0.9 }),
        row({ key: 'claude-opus-5', label: 'claude-opus-5', usd: 60, sharePct: 0.06 }),
        row({ key: 'claude-sonnet-5', label: 'claude-sonnet-5', usd: 40, sharePct: 0.04 }),
      ],
      denominatorUsd: 1000,
    })
    expect(rankedLabels(w)).toEqual(['Opus 5', 'Sonnet 5'])
    expect(rankedLabels(w)).not.toContain(BILLED_NO_MODEL_LABEL)
    expect(w.find('[data-testid="model-split-footer"]').text()).toContain('900')
    expectZeroCategoryRows(w)
  })

  it('does the same for every reason-typed remainder', () => {
    const w = mountPanel({
      rows: [
        remainder('provider-day-grain', 500),
        remainder('surface-remainder', 300, 'provider-usage'),
        row({ usd: 200, sharePct: 0.2 }),
      ],
      denominatorUsd: 1000,
      lane: 'attributed',
    })
    expect(rankedLabels(w)).toEqual(['Opus 5'])
    expectZeroCategoryRows(w)
  })
})

describe('the coverage footer (D6) prices the named models and each remainder reason', () => {
  it('divides the named total by the panel’s OWN denominator, not by Σ(known)', () => {
    const w = mountPanel({
      rows: [row({ usd: 60, sharePct: 0.6 }), remainder('unmodelled-provider-cost', 40)],
      denominatorUsd: 100,
      lane: 'attributed',
    })
    const named = w.find('[data-testid="model-split-footer-named"]').text().replace(/\s+/g, ' ')
    expect(named).toContain('Models named for $60.00')
    expect(named).toContain('60%')
    expect(named).toContain('of attributed spend')
  })

  it('segments day-grain Copilot money with its own wording and tooltip', () => {
    const w = mountPanel({
      rows: [row({ usd: 60 }), remainder('provider-day-grain', 30)],
      denominatorUsd: 90,
      lane: 'attributed',
    })
    const seg = w.find('[data-testid="model-split-footer-day-grain"]')
    expect(seg.exists()).toBe(true)
    expect(seg.text().replace(/\s+/g, ' ')).toContain(
      '$30.00 Copilot money is day-grain (provider reports no per-model dollars)',
    )
    expect(seg.attributes('title')).toBe(
      modelBucketNote(modelDriverKey(null, 'api-reconciled', 'provider-day-grain')),
    )
  })

  it('FOLDS provider-revision-drift into the awaiting-detail segment', () => {
    const w = mountPanel({
      rows: [
        row({ usd: 50 }),
        remainder('awaiting-provider-detail', 20),
        remainder('provider-revision-drift', 10, 'provider-usage'),
      ],
      denominatorUsd: 80,
      lane: 'attributed',
    })
    const seg = w.find('[data-testid="model-split-footer-awaiting"]')
    expect(seg.text().replace(/\s+/g, ' ')).toContain('$30.00 awaiting provider detail')
    expect(w.text()).not.toContain('revision')
  })

  it('an UNKNOWN reason folds into the generic remainder segment — never its own category (test 20)', () => {
    const w = mountPanel({
      rows: [
        row({ usd: 60 }),
        row({
          key: `${UNATTRIBUTED_MODEL_KEY}:reason-from-the-future`,
          label: 'Not split by model',
          usd: 25,
          gap_reason: 'reason-from-the-future',
        }),
        remainder('surface-remainder', 15, 'provider-usage'),
      ],
      denominatorUsd: 100,
      lane: 'attributed',
    })
    expect(w.find('[data-testid="model-split-footer-remainder"]').text().replace(/\s+/g, ' ')).toContain(
      '$40.00 not split by model',
    )
    expectZeroCategoryRows(w)
  })

  it('renders NO remainder segments when every dollar is named', () => {
    const w = mountPanel({ rows: [row({ usd: 100, sharePct: 1 })], denominatorUsd: 100, lane: 'attributed' })
    expect(w.find('[data-testid="model-split-footer"]').exists()).toBe(true)
    expect(w.find('[data-testid="model-split-footer-day-grain"]').exists()).toBe(false)
    expect(w.find('[data-testid="model-split-footer-awaiting"]').exists()).toBe(false)
    expect(w.find('[data-testid="model-split-footer-remainder"]').exists()).toBe(false)
  })

  it('a response containing remainder rows renders ZERO category rows, footer present (test 14)', () => {
    const w = mountPanel({
      rows: [
        row({ usd: 60 }),
        remainder('provider-day-grain', 30),
        remainder('surface-remainder', 10, 'provider-usage'),
      ],
      denominatorUsd: 100,
      lane: 'attributed',
    })
    expectZeroCategoryRows(w)
    expect(w.find('[data-testid="model-split-footer"]').exists()).toBe(true)
  })
})

describe('a remainder-ONLY response: zero category rows + footer, both widths and the billed lane (test 21)', () => {
  const remainderOnly = [remainder('provider-day-grain', 70), remainder('awaiting-provider-detail', 30)]

  it('panel, attributed lane', () => {
    const w = mountPanel({ rows: remainderOnly, denominatorUsd: 100, lane: 'attributed' })
    expect(rankedLabels(w)).toEqual([])
    expectZeroCategoryRows(w)
    expect(w.find('[data-testid="model-split-footer"]').exists()).toBe(true)
    expect(w.find('[data-testid="model-split-footer-day-grain"]').text()).toContain('$70.00')
    expect(w.find('[data-testid="model-split-footer-awaiting"]').text()).toContain('$30.00')
    expect(w.find('[data-testid="model-split-empty"]').text()).toContain('coverage line')
  })

  it('the ACROSS mount (TopModelsCard)', () => {
    const w = mount(TopModelsCard, {
      props: {
        models: {
          axis: 'model',
          headlineUsd: 100,
          rows: remainderOnly,
          concentration: { top1Pct: 0, top5Pct: 0, top10Pct: 0, avgUsd: 0, medianUsd: 0, people: 0 },
          measureLanes: { rows: 'attributed' },
        },
      },
      global: { stubs: { ChartRankedBar: RankedStub } },
    } as never) as unknown as AnyWrapper
    expect(rankedLabels(w)).toEqual([])
    expectZeroCategoryRows(w)
    expect(w.find('[data-testid="model-split-footer"]').exists()).toBe(true)
  })

  it('the REGIONAL mount (RegionalTopModels)', () => {
    const w = mount(RegionalTopModels, {
      props: { rows: remainderOnly, headlineUsd: 100, lane: 'attributed' },
      global: { stubs: { ChartRankedBar: RankedStub } },
    } as never) as unknown as AnyWrapper
    expect(rankedLabels(w)).toEqual([])
    expectZeroCategoryRows(w)
    expect(w.find('[data-testid="model-split-footer"]').exists()).toBe(true)
  })

  it('the BILLED lane (BILLED_NO_MODEL row → footer, generic wording)', () => {
    const w = mountPanel({
      rows: [row({ key: BILLED_NO_MODEL_KEY, label: BILLED_NO_MODEL_LABEL, usd: 100, sharePct: 1 })],
      denominatorUsd: 100,
      lane: 'billed',
    })
    expect(rankedLabels(w)).toEqual([])
    expectZeroCategoryRows(w)
    const footer = w.find('[data-testid="model-split-footer"]')
    expect(footer.exists()).toBe(true)
    expect(footer.text().replace(/\s+/g, ' ')).toContain('$100.00 not split by model')
    expect(footer.text()).toContain('of billed spend')
    expect(w.find('[data-testid="model-split-footer-remainder"]').attributes('title')).toBe(
      modelBucketNote(BILLED_NO_MODEL_KEY)!,
    )
  })
})

describe('the lane note names the billed denominator on the billed lane, and only there', () => {
  it('says so in the billed lane, in ONE line', () => {
    const note = mountPanel({ lane: 'billed', denominatorUsd: 1234.5 })
      .find('[data-testid="model-split-lane-note"]')
      .text()
    expect(note.replace(/\s+/g, ' ').trim()).toBe(
      "Total billed $1,234.50 — the provider's bill, so it need not match the attributed headline above.",
    )
  })

  it('renders NO lane note at all in the attributed lane', () => {
    const w = mountPanel({ lane: 'attributed' })
    expect(w.find('[data-testid="model-split-lane-note"]').exists()).toBe(false)
    expect(w.text()).not.toContain("this card's own denominator")
    expect(w.text()).not.toContain('switch to')
  })
})

describe('an empty panel says WHY it is empty', () => {
  it('distinguishes "not derived yet" from "no spend" — and shows NO footer for a zero', () => {
    const w = mountPanel({
      rows: [],
      denominatorUsd: 0,
      billedLane: billedLane({ availability: 'no-data-yet' }),
    })
    expect(w.find('[data-testid="model-split-empty"]').text()).toContain(
      'No billed model breakdown derived for this period yet',
    )
    expect(w.find('[data-testid="model-split-lane-note"]').exists()).toBe(false)
    expect(w.find('[data-testid="model-split-footer"]').exists()).toBe(false)
  })

  it('renders a loading state, never an empty ranking, while rows are null', () => {
    const w = mountPanel({ rows: null })
    expect(w.text()).toContain('Loading models')
    expect(w.find('[data-testid="model-split-empty"]').exists()).toBe(false)
    expect(w.find('[data-testid="model-split-footer"]').exists()).toBe(false)
    expect(w.find('[data-testid="model-split-lane-note"]').exists()).toBe(false)
  })
})

describe('ModelSplitPanel: one name per model (#598)', () => {
  it('merges a dated and an undated id of one model, summing the dollars', () => {
    const merged = mergeByModelLabel(
      [{ id: 'claude-haiku-4-5-20251001', usd: 2 }, { id: 'claude-haiku-4-5', usd: 3 }],
      (r) => r.id,
      (r) => r.usd,
    )
    expect(merged).toEqual([{ label: 'Haiku 4.5', value: 5, rawIds: ['claude-haiku-4-5-20251001', 'claude-haiku-4-5'] }])
  })

  it('an unknown id still renders as itself', () => {
    expect(mergeByModelLabel([{ id: 'mystery-1', usd: 1 }], (r) => r.id, (r) => r.usd)[0]!.label).toBe('mystery-1')
  })
})

describe('older model ids keep their version (#598)', () => {
  it('two different older models do not merge under one name', () => {
    const merged = mergeByModelLabel(
      [{ id: 'claude-3-5-sonnet-20241022', usd: 1 }, { id: 'claude-3-7-sonnet-20250219', usd: 2 }],
      (r) => r.id,
      (r) => r.usd,
    )
    expect(merged.map((m) => m.label)).toEqual(['Sonnet 3.7', 'Sonnet 3.5'])
  })
})
