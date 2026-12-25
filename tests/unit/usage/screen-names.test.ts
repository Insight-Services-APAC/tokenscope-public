// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { CUBE_NONE, cubeTotal, foldCube } from '../../../shared/usage/cube'
import type { SpendCube } from '../../../shared/schemas/my-month'
import { deviceToolName } from '../../../shared/schemas/device-name'
import KitExplorer from '../../../app/components/kit/KitExplorer.vue'
import TotalStrip from '../../../app/components/usage/TotalStrip.vue'

const cube: SpendCube = {
  axis: 'day',
  points: ['2026-12-01', '2026-12-02'],
  partial: null,
  projects: [],
  tools: [{ key: 'claude', label: 'Claude' }],
  models: [{ key: 'claude-opus-5-5', label: 'claude-opus-5-5' }],
  kinds: [{ key: 'development', label: 'development' }],
  people: [{ key: 'p1', label: 'Rosa Holm' }],
  cells: [
    [0, -1, 0, 0, 0, 0, 20],
    [1, -1, 0, 0, 0, -1, 90],
  ],
  unpriced_tools: [],
} as unknown as SpendCube

describe('names as the screens show them', () => {
  it('names a model for people and capitalises a kind, keeping the keys', () => {
    expect(foldCube(cube, 'model')[0]).toMatchObject({ key: 'claude-opus-5-5', label: 'Opus 5.5' })
    expect(foldCube(cube, 'kind')[0]).toMatchObject({ key: 'development', label: 'Development' })
  })

  it('names Copilot and Microsoft tools instead of showing their ids', () => {
    for (const tool of ['copilot-cli', 'copilot-agent', 'm365-copilot']) expect(deviceToolName(tool)).not.toBe(tool)
  })

  it('puts the people who are not named after those who are, even when they used more', () => {
    expect(foldCube(cube, 'person')[0]!.key).toBe(CUBE_NONE)
    const w = mount(KitExplorer, { props: { cube, layout: 'lists', dims: [{ key: 'person', label: 'Who' }], noneLabels: { person: 'Other people' } } })
    const text = w.text()
    expect(text.indexOf('Rosa Holm')).toBeGreaterThan(-1)
    expect(text.indexOf('Rosa Holm')).toBeLessThan(text.indexOf('Other people'))
  })

  it('marks the month as at least when usage is known to be missing', () => {
    const strip = (missing: boolean) => mount(TotalStrip, { props: { cube, total: cubeTotal(cube), currentMonth: '2026-12', missing } }).get('[data-testid="total"]').text()
    expect(strip(false)).not.toContain('or more')
    expect(strip(true)).toContain('or more')
  })

  it('gives no change against a month that is only a floor, and leaves the running month out of the average', () => {
    const month = (atLeast: boolean) => ({ month: '2026-12', is_current: true, settled_through: '2026-12-02', previous: { month: '2026-11', days: [50, 5], at_least: atLeast } }) as never
    const strip = (props: object) => mount(TotalStrip, { props: { cube, total: cubeTotal(cube), currentMonth: '2026-12', ...props } }).find('[data-testid="comparison"]')
    expect(strip({ month: month(false) }).text()).toBe('100% more than November by day 2')
    expect(strip({ month: month(true) }).exists()).toBe(false)
    const months = { ...cube, axis: 'month', points: ['2026-11', '2026-12'], partial: '2026-12' } as SpendCube
    expect(strip({ cube: months, total: cubeTotal(months) }).text()).toBe('$20 a month on average')
  })
})
