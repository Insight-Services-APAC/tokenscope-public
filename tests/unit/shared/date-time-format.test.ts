import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { dateTimeFormat } from '../../../shared/format/date-time-format'
import { formatMonthWords } from '../../../shared/format/month-words'

describe('dateTimeFormat: one formatter per locale and options', () => {
  it('hands back the same formatter for the same locale and options', () => {
    const a = dateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Australia/Sydney' })
    const b = dateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Australia/Sydney' })
    expect(a).toBe(b)
  })

  it('keeps a different zone or locale apart, so a cached formatter never answers for another', () => {
    const t = Date.parse('2026-12-05T06:00:00Z')
    const opts = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
    expect(dateTimeFormat('en-GB', { ...opts, timeZone: 'UTC' }).format(t)).toBe('06:00')
    expect(dateTimeFormat('en-GB', { ...opts, timeZone: 'Australia/Sydney' }).format(t)).toBe('17:00')
    expect(dateTimeFormat('en-US', { ...opts, timeZone: 'UTC' })).not.toBe(dateTimeFormat('en-GB', { ...opts, timeZone: 'UTC' }))
  })

  it('formats month words exactly as before, on the first call and a repeat', () => {
    const t = Date.parse('2026-09-03T12:00:00Z')
    expect(formatMonthWords('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }, t)).toBe('3 Sep')
    expect(formatMonthWords('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }, t)).toBe('3 Sep')
  })
})

const ROOT = join(__dirname, '..', '..', '..')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(vue|ts)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(p)
  }
  return out
}

function builtFormatterLines(src: string): number[] {
  return src
    .split('\n')
    .flatMap((line, i) =>
      /new Intl\.DateTimeFormat\(/.test(line) && !/\.resolvedOptions\(\)/.test(line) && !/^\s*(\/\/|\*)/.test(line) ? [i + 1] : [],
    )
}

describe('no code builds an Intl.DateTimeFormat in place', () => {
  it('flags a formatter built in place, and passes a zone check and a comment (negative control)', () => {
    expect(builtFormatterLines("x\nconst t = new Intl.DateTimeFormat('en-GB', { hour: '2-digit' }).format(n)")).toEqual([2])
    expect(builtFormatterLines("new Intl.DateTimeFormat('en-US', { timeZone: z }).resolvedOptions().timeZone")).toEqual([])
    expect(builtFormatterLines('// new Intl.DateTimeFormat(locale)')).toEqual([])
  })

  it('reads the app and shared sources, and finds the dateTimeFormat callers (the scan is live)', () => {
    const files = ['app', 'shared'].flatMap((d) => walk(join(ROOT, d)))
    expect(files.length).toBeGreaterThan(200)
    expect(files.filter((p) => readFileSync(p, 'utf8').includes('dateTimeFormat(')).length).toBeGreaterThanOrEqual(10)
  })

  it('app and shared build date formatters only through dateTimeFormat', () => {
    const found = ['app', 'shared']
      .flatMap((d) => walk(join(ROOT, d)))
      .filter((p) => !p.endsWith(join('shared', 'format', 'date-time-format.ts')))
      .flatMap((p) => builtFormatterLines(readFileSync(p, 'utf8')).map((n) => `${relative(ROOT, p)}:${n}`))
    expect(found).toEqual([])
  })
})
