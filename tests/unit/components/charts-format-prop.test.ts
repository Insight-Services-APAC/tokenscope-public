// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ChartsStackedBars from '../../../app/components/charts/StackedBars.vue'

const today = '2026-08-04'

describe('ChartsStackedBars format prop', () => {
  it('defaults to the original $X.XX tooltip (unchanged)', () => {
    const w = mount(ChartsStackedBars, {
      props: { rows: [{ day: today, key: 'opus', value: 12.34 }], windowDays: 7, endDay: today },
    })
    expect(w.find('title').text()).toContain(': $12.34')
  })

  it('the default groups thousands like the rest of the page: $1,339.57 (#617)', () => {
    const w = mount(ChartsStackedBars, {
      props: { rows: [{ day: today, key: 'opus', value: 1339.57 }], windowDays: 7, endDay: today },
    })
    expect(w.find('title').text()).toContain(': $1,339.57')
  })

  it('uses a custom formatter when provided', () => {
    const w = mount(ChartsStackedBars, {
      props: {
        rows: [{ day: today, key: 'opus', value: 12.34 }],
        windowDays: 7,
        endDay: today,
        format: (v: number) => `${v.toFixed(0)} cr`,
      },
    })
    const t = w.find('title').text()
    expect(t).toContain('12 cr')
    expect(t).not.toContain('$12.34')
  })
})
