import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fmtInstant } from '../../../app/composables/useFormat'

const ROOT = join(__dirname, '..', '..', '..')
const DIRS = ['app', 'shared', 'server'].map((d) => join(ROOT, d))

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(vue|ts)$/.test(name)) out.push(p)
  }
  return out
}

function argCount(src: string, open: number): number {
  let depth = 0
  let count = 0
  let current = false
  for (let i = open; i < src.length; i++) {
    const c = src[i]!
    if (depth === 1 && c === ',') {
      if (current) count++
      current = false
      continue
    }
    if ('([{'.includes(c)) {
      depth++
      if (depth > 1) current = true
    } else if (')]}'.includes(c)) {
      depth--
      if (depth === 0) return count + (current ? 1 : 0)
      current = true
    } else if (depth >= 1 && !/\s/.test(c)) current = true
  }
  return count + (current ? 1 : 0)
}

const ZONE_ARG: Record<string, number> = { fmtInstant: 2, fmtSessionSpan: 3 }

export function zonelessCalls(src: string): number[] {
  const lines: number[] = []
  const re = /\b(fmtInstant|fmtSessionSpan)\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const before = src.slice(Math.max(0, m.index - 9), m.index)
    if (/function\s$/.test(before)) continue
    if (argCount(src, m.index + m[0].length - 1) < ZONE_ARG[m[1]!]!) lines.push(src.slice(0, m.index).split('\n').length)
  }
  return lines
}

describe('instants name their zone (#643)', () => {
  it('every fmtInstant and fmtSessionSpan call passes a zone', () => {
    const bad: string[] = []
    for (const dir of DIRS) {
      for (const file of walk(dir)) {
        for (const line of zonelessCalls(readFileSync(file, 'utf8'))) bad.push(`${relative(ROOT, file)}:${line}`)
      }
    }
    expect(bad).toEqual([])
  })

  it('the detector sees a zoneless call and passes a zoned one', () => {
    expect(zonelessCalls('{{ fmtInstant(item.created_at) }}')).toEqual([1])
    expect(zonelessCalls('{{ fmtInstant(item.created_at, viewerZone) }}')).toEqual([])
    expect(zonelessCalls('fmtInstant(f(a, b))')).toEqual([1])
    expect(zonelessCalls('fmtInstant(value,)')).toEqual([1])
    expect(zonelessCalls('fmtSessionSpan(first, last)')).toEqual([1])
    expect(zonelessCalls('fmtSessionSpan(first, last, zone, { utcLabel: true })')).toEqual([])
    expect(zonelessCalls('export function fmtInstant(\n  iso: string,\n  timeZone: string,\n)')).toEqual([])
  })

  it('the same instant reads the same in the same zone, whatever the host', () => {
    expect(fmtInstant('2026-09-30T23:30:00Z', 'UTC')).toBe('30 Sep 2026, 23:30')
    expect(fmtInstant('2026-09-30T23:30:00Z', 'Australia/Sydney')).toBe('1 Oct 2026, 09:30')
  })
})
