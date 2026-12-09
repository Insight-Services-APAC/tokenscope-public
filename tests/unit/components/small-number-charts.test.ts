// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ChartTrend from '../../../app/components/reporting/charts/ChartTrend.client.vue'
import ActiveUsersTrendCard from '../../../app/components/reporting/across/ActiveUsersTrendCard.vue'
import { compositionDeltaText } from '../../../app/components/reporting/charts/composition-delta-text'
import type { CompositionDelta } from '../../../app/components/reporting/charts/weekly-lanes'

const VChartStub = { name: 'VChart', props: ['option'], template: '<div data-testid="vchart" />' }
const global = { stubs: { ClientOnly: { template: '<div><slot /></div>' }, VChart: VChartStub, UiCard: { template: '<div><slot /></div>' } } }

type Opt = { yAxis: { minInterval?: number; min: number } }
const optionOf = (w: ReturnType<typeof mount>) => w.findComponent(VChartStub).props('option') as Opt

const SERIES = [{ name: 'Claude Code', key: 'claude-code', data: [{ x: '2026-07-01', y: 1 }, { x: '2026-07-02', y: 0 }] }]

describe('count axis', () => {
  it('asks for whole-number ticks only when told the values are counts', () => {
    expect(optionOf(mount(ChartTrend, { props: { series: SERIES, integerAxis: true }, global })).yAxis.minInterval).toBe(1)
    expect(optionOf(mount(ChartTrend, { props: { series: SERIES }, global })).yAxis.minInterval).toBeUndefined()
  })

  it('the active developers chart is a count chart', () => {
    const w = mount(ActiveUsersTrendCard, {
      props: { active: { window: { from: '2026-07-01', to: '2026-07-02' }, series: [{ day: '2026-07-01', claudeCode: 1, copilot: 0 }, { day: '2026-07-02', claudeCode: 0, copilot: 0 }] } },
      global,
    })
    expect(optionOf(w).yAxis.minInterval).toBe(1)
  })
})

describe('compositionDeltaText', () => {
  const d = (over: Partial<CompositionDelta>): CompositionDelta => ({
    nonCodeAvgWeekUsd: 10,
    nonCodePriorAvgWeekUsd: 8,
    nonCodeMomPct: 0.25,
    nonCodeSharePct: 0.2,
    nonCodeShareDeltaPts: 0.03,
    ...over,
  })

  it('compares two real figures', () => {
    expect(compositionDeltaText(d({}))).toBe('Non-Code surfaces $10.00/wk, up 25% MoM · share 20%, up 3.0 pts')
  })

  it('says none recorded, not a comparison, when both periods are zero', () => {
    const s = compositionDeltaText(d({ nonCodeAvgWeekUsd: 0, nonCodePriorAvgWeekUsd: 0, nonCodeMomPct: null, nonCodeSharePct: 0, nonCodeShareDeltaPts: 0 }))
    expect(s).toBe('All of it is coding tools in this period. Other AI surfaces: none recorded.')
    expect(s).not.toMatch(/down|MoM|pts|%/)
  })

  it('names the earlier figure when this period is zero and the last was not', () => {
    const s = compositionDeltaText(d({ nonCodeAvgWeekUsd: 0, nonCodeMomPct: -1, nonCodeSharePct: 0, nonCodeShareDeltaPts: -0.1 }))
    expect(s).toBe('Other AI surfaces: none recorded, down from $8.00/wk')
    expect(s).not.toContain('100%')
  })

  it('drops a share change that rounds to zero points', () => {
    expect(compositionDeltaText(d({ nonCodeShareDeltaPts: 0.0001 }))).not.toContain('pts')
    expect(compositionDeltaText(null)).toBeNull()
  })
})
