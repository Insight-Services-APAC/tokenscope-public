import { describe, expect, it } from 'vitest'
import type { CubeCell, SpendCube } from '../../../shared/schemas/my-month'
import { CUBE_NONE, coveredShares, cubeTotal, foldCube, moveInCube, pointStats } from '../../../shared/usage/cube'

const cube = (cells: CubeCell[], extra: Partial<SpendCube> = {}): SpendCube => ({
  axis: 'day',
  points: ['2026-12-01', '2026-12-02', '2026-12-03'],
  partial: '2026-12-03',
  projects: [
    { key: 'a', label: 'Claims portal' },
    { key: 'b', label: 'Data platform', ended: true },
  ],
  tools: [
    { key: 'claude', label: 'Claude' },
    { key: 'codex', label: 'OpenAI Codex' },
  ],
  models: [{ key: 'm1', label: 'Model one' }],
  kinds: [{ key: 'development', label: 'Development' }],
  people: [],
  cells,
  unpriced_tools: [],
  ...extra,
})

const cents = (xs: number[]) => xs.reduce((a, x) => a + Math.round(x * 100), 0)

const base = () =>
  cube([
    [0, 0, 0, 0, 0, -1, 10],
    [1, 1, 0, 0, -1, -1, 5],
    [2, -1, 1, -1, -1, -1, 2],
  ])

describe('foldCube', () => {
  it('orders rows largest first and names the ones without a project', () => {
    const rows = foldCube(base(), 'project')
    expect(rows.map((r) => [r.label, r.usd])).toEqual([
      ['Claims portal', 10],
      ['Data platform', 5],
      ['Without a project', 2],
    ])
    expect(rows[1]!.ended).toBe(true)
    expect(rows[2]!.key).toBe(CUBE_NONE)
    expect(rows[0]!.series).toEqual([10, 0, 0])
    expect(foldCube(base(), 'kind').map((r) => r.label)).toContain('No label yet')
  })

  it('cuts thirds of a cent so the rows and their points add to the shown total', () => {
    const c = cube(
      [
        [0, 0, 0, 0, 0, -1, 0.003333],
        [1, 1, 0, 0, 0, -1, 0.003333],
        [2, -1, 0, 0, 0, -1, 0.003334],
      ],
    )
    const total = cubeTotal(c)
    const rows = foldCube(c, 'project')
    expect(total.usd).toBe(0.01)
    expect(cents(rows.map((r) => r.usd))).toBe(1)
    expect(cents(total.series)).toBe(1)
    for (const row of rows) expect(cents(row.series)).toBe(cents([row.usd]))
  })

  it('filters by any dimension, none included', () => {
    expect(foldCube(base(), 'tool', { project: null }).map((r) => [r.key, r.usd])).toEqual([['codex', 2]])
    expect(cubeTotal(base(), { project: 'a', tool: 'claude' }).usd).toBe(10)
  })

  it('marks a floor, rounds its parts down, and keeps a tool that has only unpriced usage', () => {
    const c = cube([[0, 0, 0, 0, 0, -1, 1.239]], { unpriced_tools: [1] })
    expect(cubeTotal(c)).toMatchObject({ usd: 1.23, at_least: true })
    expect(foldCube(c, 'tool').map((r) => [r.key, r.usd, r.at_least])).toEqual([
      ['claude', 1.23, false],
      ['codex', 0, true],
    ])
    expect(cubeTotal(c, { project: 'a' })).toMatchObject({ usd: 1.24, at_least: false })
  })
})

describe('usage with no price', () => {
  it('keeps a filtered total a floor through its cell of 0', () => {
    const c = cube([[0, 0, 0, 0, 0, -1, 5], [0, 1, 1, 0, 0, -1, 0]], { unpriced_tools: [1] })
    expect(cubeTotal(c, { project: 'b' })).toMatchObject({ usd: 0, at_least: true })
    expect(cubeTotal(c, { project: 'a' }).at_least).toBe(false)
    expect(foldCube(c, 'project').find((r) => r.key === 'b')).toMatchObject({ usd: 0, at_least: true })
  })
})

describe('pointStats and coveredShares', () => {
  it('leaves the partial point out of usual and out of biggest', () => {
    expect(pointStats([4, 6, 100], base().points, '2026-12-03')).toEqual({ biggest: { index: 1, point: '2026-12-02', usd: 6 }, usual: 5 })
    expect(pointStats([0, 0, 0], base().points, null)).toEqual({ biggest: null, usual: 0 })
  })

  it('says what share has a project and a kind of work', () => {
    const s = coveredShares(base())
    expect(s.project).toBeCloseTo(15 / 17)
    expect(s.kind).toBeCloseTo(10 / 17)
  })
})

describe('moveInCube', () => {
  it('moves a session to a project and a kind without changing the total or the input', () => {
    const before = base()
    const after = moveInCube(before, {
      usd: 1.5,
      tool: 'codex',
      from_day: '2026-12-03',
      to_day: '2026-12-03',
      from: { project: null, kind: null },
      to: { project: { key: 'c', label: 'Field app' }, kind: { key: 'review', label: 'Review' } },
    })
    expect(cubeTotal(after).usd).toBe(17)
    expect(foldCube(after, 'project').find((r) => r.key === 'c')?.usd).toBe(1.5)
    expect(foldCube(after, 'project').find((r) => r.key === CUBE_NONE)?.usd).toBe(0.5)
    expect(foldCube(after, 'kind').find((r) => r.key === 'review')?.usd).toBe(1.5)
    expect(before).toEqual(base())
  })

  it('moves the whole amount when the named model holds only part of it', () => {
    const c = cube([[0, 0, 0, 0, 0, -1, 1], [0, 0, 0, 1, 0, -1, 9]])
    const after = moveInCube(c, { usd: 5, models: [c.models[0]!.key], from: { project: 'a' }, to: { project: null } })
    expect(foldCube(after, 'project').find((r) => r.key === CUBE_NONE)?.usd).toBe(5)
  })

  it('takes a label off, and leaves the cube alone when nothing can be the session', () => {
    const off = moveInCube(base(), { usd: 10, from: { project: 'a' }, to: { project: null } })
    expect(foldCube(off, 'project').find((r) => r.key === CUBE_NONE)?.usd).toBe(12)
    const same = base()
    expect(moveInCube(same, { usd: 1, tool: 'nope', to: { kind: null } })).toBe(same)
  })
})
