import { describe, it, expect } from 'vitest'
import { allocateCents, allocateCentsFixed } from '../../../shared/usage/allocate-cents'

const sumCents = (vals: readonly number[]): number => vals.reduce((a, v) => a + Math.round(v * 100), 0)

describe('allocateCents / allocateCentsFixed — largest-remainder allocation (#142)', () => {
  it('THE DRIFT CASE: [3.334, 3.334, 3.332] allocates to strings summing to exactly 10.00', () => {
    const fixed = allocateCentsFixed([3.334, 3.334, 3.332])
    expect(fixed).toHaveLength(3)
    const totalCents = fixed.reduce((a, s) => a + Math.round(Number(s) * 100), 0)
    expect(totalCents).toBe(1000)
    expect(fixed[2]).toBe('3.33')
    expect(fixed.filter((s) => s === '3.34')).toHaveLength(1)
    expect(fixed.filter((s) => s === '3.33')).toHaveLength(2)
  })

  it('already-cent-exact parts pass through unchanged', () => {
    expect(allocateCents([1.25, 2.5, 0.01])).toEqual([1.25, 2.5, 0.01])
    expect(allocateCentsFixed([1.25, 2.5, 0.01])).toEqual(['1.25', '2.50', '0.01'])
  })

  it('a single part rounds to the rounded total', () => {
    expect(allocateCents([7.777])).toEqual([7.78])
    expect(allocateCentsFixed([7.777])).toEqual(['7.78'])
  })

  it('an empty array yields an empty allocation (and never loops)', () => {
    expect(allocateCents([])).toEqual([])
    expect(allocateCentsFixed([])).toEqual([])
  })

  it('non-finite parts are treated as 0 — one NaN cannot poison the lanes', () => {
    expect(allocateCents([Number.NaN, 1.0])).toEqual([0, 1])
    expect(allocateCents([Number.POSITIVE_INFINITY, 2.5])).toEqual([0, 2.5])
    expect(allocateCentsFixed([Number.NaN, 1.005, 1.005])).toEqual(['0.00', '1.01', '1.00'])
  })

  it('an explicit total OVERRIDES the parts sum (the finance.get.ts shape: lanes vs agg total)', () => {
    const alloc = allocateCents([1.0, 1.0], 3.0)
    expect(sumCents(alloc)).toBe(300)
    expect(alloc).toEqual([1.5, 1.5])
    expect(allocateCents([1.0, 1.0], Number.NaN)).toEqual([1, 1])
  })

  it('a NEGATIVE leftover (total rounds below the floors) removes cents from the SMALLEST remainders', () => {
    const alloc = allocateCents([1.999, 2.001], 3.98)
    expect(sumCents(alloc)).toBe(398)
    expect(alloc).toEqual([1.99, 1.99])
    const alloc2 = allocateCents([1.3, 2.4], 3.68)
    expect(sumCents(alloc2)).toBe(368)
    expect(alloc2).toEqual([1.29, 2.39])
  })

  it('PROPERTY: for random 5-part arrays, Σ allocateCents(parts) == round(Σ parts, 2) to the cent', () => {
    let seed = 0xc0ffee
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    for (let iter = 0; iter < 500; iter++) {
      const parts = Array.from({ length: 5 }, () => Math.round(rand() * 200000) / 10000)
      const rawTotal = parts.reduce((a, b) => a + b, 0)
      const alloc = allocateCents(parts)
      expect(alloc).toHaveLength(5)
      for (const v of alloc) {
        expect(Math.abs(v * 100 - Math.round(v * 100))).toBeLessThan(1e-6)
      }
      expect(sumCents(alloc)).toBe(Math.round(rawTotal * 100))
      for (let i = 0; i < parts.length; i++) {
        expect(Math.abs(alloc[i]! - parts[i]!)).toBeLessThan(0.011)
      }
    }
  })

  it('treats a part whose cents product lands just under a whole cent as that whole cent', () => {
    expect(allocateCents([8.2, 0.29, 8.2], 16.68)).toEqual([8.19, 0.29, 8.2])
  })
})
