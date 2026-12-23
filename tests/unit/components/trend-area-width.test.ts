// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import TrendArea from '../../../app/components/charts/TrendArea.vue'

const props = { series: [{ day: '2026-12-01', cost_usd: '63.20' }], windowDays: 30, endDay: '2026-12-02' }

afterEach(() => vi.unstubAllGlobals())

async function at(width: number) {
  let tell: (e: Array<{ contentRect: { width: number } }>) => void = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: typeof tell) { tell = cb }
    observe() {}
    disconnect() {}
  })
  const w = mount(TrendArea, { props })
  tell([{ contentRect: { width } }])
  await nextTick()
  return { box: w.get('svg').attributes('viewBox'), font: w.get('svg text').attributes('font-size') }
}

describe('TrendArea on a narrow screen', () => {
  it('is drawn at the width it has, so its text keeps its size on a phone', async () => {
    expect(await at(330)).toEqual({ box: '0 0 330 160', font: '11' })
  })
  it('keeps its drawing size on a desktop, and when it is hidden', async () => {
    expect(await at(1100)).toEqual({ box: '0 0 720 160', font: '9' })
    expect(await at(0)).toEqual({ box: '0 0 720 160', font: '9' })
  })
})
