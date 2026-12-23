// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import CcChargeParts from '../../../app/components/reporting/cost-centre/CcChargeParts.vue'
import ChargebackSplitCard from '../../../app/components/reporting/ChargebackSplitCard.vue'
import RegionRankCard from '../../../app/components/reporting/across/RegionRankCard.vue'
import RegionalChargebackRank from '../../../app/components/reporting/regional/RegionalChargebackRank.vue'
import MonthSpark from '../../../app/components/charts/MonthSpark.vue'
import { buildChargebackLaneTrend, buildChargebackLaneTrendWeekly } from '../../../app/components/reporting/build-chargeback-trend'
import { chargeText, gapNote, openaiProvisional, sumCharges } from '../../../app/components/reporting/charge-text'
import { regionOpeningSentence } from '../../../shared/reports/region-opening'
import type { CostCentreDrill } from '../../../app/components/reporting/cost-centre/cost-centre-view-types'
import type { ChargeDailyPoint, ChargeLanePoint } from '../../../shared/reports/types'

const global = { stubs: { ClientOnly: { template: '<div><slot /></div>' }, ChartRankedBar: true, ChartDonut: true, NuxtLink: true } }

const drill = (kpis: object, over: object = {}) =>
  ({
    meta: { month: '2026-10', settledThrough: '2026-10-30' },
    kpis: { genuineUsd: 1, chargeableUsd: 1683.8, activeUsers: 9, momDeltaPct: null, chargeMomDeltaPct: null, ...kpis },
    copilot: { pending: false, chargeableUsd: 73.6 },
    ...over,
  }) as unknown as CostCentreDrill
const parts = (d: CostCentreDrill) => mount(CcChargeParts, { props: { drill: d } })
const cell = (w: ReturnType<typeof parts>, id: string) => w.get(`[data-testid="cc-charge-${id}"] dd`).text()

describe('Business Unit: what the charge is made of', () => {
  it('names each provider, and says OpenAI is provisional and can change', () => {
    const w = parts(drill({ chargeableUsd: 2096.1, anthropicChargeableUsd: 1610.2, openaiChargeableUsd: 412.3 }))
    expect([cell(w, 'anthropic'), cell(w, 'openai'), cell(w, 'copilot')]).toEqual(['$1,610.20', '$412.30', '$73.60'])
    expect(w.text()).toContain('provisional')
    expect(w.text()).toContain("OpenAI amounts can change until the end of the next month, and OpenAI's invoice is final.")
  })

  it('says at least, or Unknown, for a part OpenAI did not price', () => {
    const some = parts(drill({ anthropicChargeableUsd: 1610.2, openaiChargeableUsd: 200, chargeIncomplete: true }))
    expect(cell(some, 'openai')).toBe('at least $200.00')
    const none = parts(drill({ anthropicChargeableUsd: 1610.2, openaiChargeableUsd: null, chargeIncomplete: true }))
    expect(cell(none, 'openai')).toBe('Unknown')
    expect(none.text()).not.toContain('$0.00')
  })

  it('on the credits plan says so and charges nothing for it', () => {
    const w = parts(drill({}, { openaiPlan: 'credits' }))
    expect(cell(w, 'openai')).toBe('credits plan, not charged')
    expect(cell(w, 'anthropic')).toBe('$1,610.20')
    expect(w.text()).toContain('never turns them into a charge')
  })

  it('draws nothing when OpenAI has no part in it', () => {
    expect(parts(drill({})).find('[data-testid="cc-charge-parts"]').exists()).toBe(false)
  })
})

describe('charge words', () => {
  it('a sum with an unknown part is a floor, and unknown when nothing is priced', () => {
    expect(sumCharges([{ usd: 3 }, { usd: null, incomplete: true }])).toEqual({ usd: 3, incomplete: true })
    expect(sumCharges([{ usd: 0 }, { usd: null, incomplete: true }])).toEqual({ usd: null, incomplete: true })
    expect(sumCharges([])).toEqual({ usd: 0, incomplete: false })
  })

  it('an amount that can also fall is incomplete, never at least', () => {
    expect(chargeText(6, 'may-fall')).toBe('$6.00 (incomplete)')
    expect(chargeText(null, 'may-fall')).toBe('Unknown')
    expect(sumCharges([{ usd: 6, incomplete: 'may-fall' }, { usd: 4, incomplete: true }])).toEqual({ usd: 10, incomplete: 'may-fall' })
    expect(gapNote([undefined, true])).toContain('at least what is shown')
    expect(gapNote([true, 'may-fall'])).toContain('it can go up or down')
    expect(gapNote([undefined])).toBeNull()
  })

  it('a month is provisional until the end of the month after it, by the server clock', () => {
    expect(openaiProvisional({ month: '2026-10', settledThrough: '2026-11-29' })).toBe(true)
    expect(openaiProvisional({ month: '2026-10', settledThrough: '2026-11-30' })).toBe(false)
    expect(openaiProvisional({ month: '2027-01', settledThrough: '2027-02-27' })).toBe(true)
    expect(openaiProvisional({ month: '2027-01', settledThrough: '2027-02-28' })).toBe(false)
  })

  it('the opening sentence says at least or unknown, and names no share of a floor', () => {
    const base = {
      name: 'The company', lens: 'chargeback' as const, changePct: null, activeUsers: 0, monthLabel: 'October 2026', range: null,
      monthToDate: false, groups: [{ label: 'A', value: 90 }, { label: 'B', value: null }, { label: 'C', value: 9 }], groupNoun: { one: 'region', many: 'regions' },
    }
    expect(regionOpeningSentence({ ...base, totalUsd: 99.9, incomplete: true })).toBe('The company has at least $99 chargeable in October 2026.')
    expect(regionOpeningSentence({ ...base, totalUsd: null, incomplete: true })).toBe('The company has an unknown amount chargeable in October 2026.')
  })
})

describe('regions', () => {
  const split = (openaiUsd: number | null, chargeIncomplete?: true) =>
    mount(ChargebackSplitCard, {
      global,
      props: { split: { anthropicUsd: 60, openaiUsd, copilotUsd: 20, ...(chargeIncomplete ? { chargeIncomplete } : {}) }, openaiProvisional: true },
    })

  it('the split counts OpenAI in the shares', () => {
    const w = split(20)
    expect(w.get('[data-testid="chargeback-split-openai"]').text()).toContain('$20.00')
    expect(w.get('[data-testid="chargeback-split-anthropic"]').text()).toContain('60')
  })

  it('works no share from a total that is only a floor', () => {
    const w = split(null, true)
    expect(w.get('[data-testid="chargeback-split-openai"]').text()).toContain('Unknown')
    expect(w.text()).not.toContain('%')
  })

  it('has no OpenAI card without an OpenAI charge', () => {
    const w = mount(ChargebackSplitCard, { global, props: { split: { anthropicUsd: 60, copilotUsd: 20 } } })
    expect(w.text()).not.toContain('OpenAI')
  })

  it('ranks a region with an unknown amount last and says Unknown', () => {
    const w = mount(RegionRankCard, {
      global,
      props: {
        lane: 'chargeback', cards: [],
        chargebackRows: [
          { regionId: null, label: 'No region', chargeableUsd: null, chargeIncomplete: true },
          { regionId: 'r1', label: 'North', chargeableUsd: 12.5 },
        ],
      },
    })
    const rows = w.findAll('tbody tr').map((r) => r.text())
    expect(rows[0]).toContain('North')
    expect(rows[1]).toContain('Unknown')
    expect(w.text()).not.toContain('$0.00')
  })

  it('keeps the shares of the other regions when the company total is known', () => {
    const w = mount(RegionRankCard, {
      global,
      props: {
        lane: 'chargeback', cards: [], totalComplete: true,
        chargebackRows: [
          { regionId: null, label: 'No region', chargeableUsd: 6, chargeIncomplete: 'may-fall' },
          { regionId: 'r1', label: 'North', chargeableUsd: 4, chargeIncomplete: true },
          { regionId: 'r2', label: 'South', chargeableUsd: 10 },
        ],
      },
    })
    const [south, none, north] = w.findAll('tbody tr').map((r) => r.text())
    expect(south).toContain('50')
    expect(none).toContain('$6.00 (incomplete)')
    expect(none).toContain('Unknown')
    expect(north).toContain('at least $4.00')
  })

  it('leaves a Business Unit with an unknown amount out of the bars, by name', () => {
    const w = mount(RegionalChargebackRank, {
      global,
      props: { rows: [{ key: 'a', label: 'Cloud Platforms', value: null, chargeIncomplete: true }, { key: 'b', label: 'Data', value: 5 }] },
    })
    expect(w.get('[data-testid="regional-chargeback-not-ranked"]').text()).toContain('Cloud Platforms')
  })
})

describe('charts never draw an unknown amount as $0', () => {
  const days = Array.from({ length: 14 }, (_, i) => `2026-10-${String(i + 5).padStart(2, '0')}`)
  const series: ChargeDailyPoint[] = days.map((day, i) => (i === 3 ? { day, chargeUsd: 1, chargeIncomplete: true } : { day, chargeUsd: 3 }))
  const lanes: ChargeLanePoint[] = days.flatMap((day, i) => [
    { day, lane: 'claude', chargeUsd: 1 },
    i === 3 ? { day, lane: 'openai', chargeUsd: null, chargeIncomplete: true as const } : { day, lane: 'openai', chargeUsd: 2 },
  ])

  it('the daily trend has a gap, says Unknown, and projects no run rate from that month', () => {
    const b = buildChargebackLaneTrend(lanes, series, '2026-10')
    const openai = b.series.find((s) => s.key === 'openai')!
    expect(openai.name).toBe('OpenAI')
    expect(openai.data[3]).toEqual({ x: '2026-10-08', y: null, text: 'Unknown' })
    expect(openai.data[4]).toEqual({ x: '2026-10-09', y: 2 })
    expect(b.totalTail).toEqual([])
  })

  it('a week with an unknown day is a floor, with no shares', () => {
    const b = buildChargebackLaneTrendWeekly(lanes, series, '2026-10-18')
    const openai = b.series.find((s) => s.key === 'openai')!
    expect(openai.data[0]).toEqual({ x: '2026-10-05', y: 12, text: 'at least $12.00' })
    expect(b.shareSeries.map((s) => s.data[0]!.y)).toEqual([null, null])
    expect(b.shareSeries.every((s) => typeof s.data[1]!.y === 'number')).toBe(true)
  })

  it('the small line breaks at an unknown day', () => {
    const w = mount(MonthSpark, { props: { data: [1, 2, null, 3, 4] } })
    expect(w.findAll('[data-testid="month-spark-line"]')).toHaveLength(2)
    expect(mount(MonthSpark, { props: { data: [1, 2, 3] } }).findAll('[data-testid="month-spark-line"]')).toHaveLength(1)
  })
})
