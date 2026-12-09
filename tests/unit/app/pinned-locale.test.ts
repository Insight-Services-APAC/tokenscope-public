import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')
const DIRS = ['app', 'shared'].map((d) => join(ROOT, d))

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(vue|ts)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(p)
  }
  return out
}

const CALL =
  /(\.toLocale(?:Date|Time)?String|\.localeCompare|\bIntl\.(?:DateTimeFormat|NumberFormat|PluralRules|RelativeTimeFormat|ListFormat|Collator|DisplayNames|Segmenter)|\bformatMonthWords|\bdateTimeFormat)\s*(?:\?\.)?\s*\(/g

function argsFrom(src: string, start: number): string[] {
  const args: string[] = []
  let depth = 1
  let last = start
  let quote: string | null = null
  for (let i = start; i < src.length; i++) {
    const c = src[i]!
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) {
      depth--
      if (depth === 0) {
        args.push(src.slice(last, i))
        break
      }
    } else if (c === ',' && depth === 1) {
      args.push(src.slice(last, i))
      last = i + 1
    }
  }
  return args.map((a) => a.trim())
}

function isLiteral(arg: string | undefined): boolean {
  if (!arg) return false
  return /^'[^']*'$/.test(arg) || /^"[^"]*"$/.test(arg) || (/^`[^`]*`$/.test(arg) && !arg.includes('${'))
}

export function unpinnedLocaleCalls(src: string): number[] {
  const lines = src.split('\n')
  const out: number[] = []
  let m: RegExpExecArray | null
  CALL.lastIndex = 0
  while ((m = CALL.exec(src))) {
    const lineNo = src.slice(0, m.index).split('\n').length
    const line = lines[lineNo - 1] ?? ''
    const trimmed = line.trim()
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue
    if (/\bfunction\s+$/.test(src.slice(Math.max(0, m.index - 20), m.index))) continue
    const after = m.index + m[0].length
    const args = argsFrom(src, after)
    const locale = m[1] === '.localeCompare' ? args[1] : args[0]
    if (isLiteral(locale)) continue
    if (m[1] === 'Intl.DateTimeFormat' && /^\)\s*\.resolvedOptions\(\)/.test(src.slice(after))) continue
    const prev = lines[lineNo - 2] ?? ''
    if (/\/\/\s*locale-ok:\s*\S/.test(line) || /\/\/\s*locale-ok:\s*\S/.test(prev)) continue
    out.push(lineNo)
  }
  return out
}

describe('unpinnedLocaleCalls', () => {
  it('flags a call with no locale, undefined, or a non-literal locale', () => {
    expect(unpinnedLocaleCalls('n.toLocaleString()')).toEqual([1])
    expect(unpinnedLocaleCalls("d.toLocaleString(undefined, { month: 'long' })")).toEqual([1])
    expect(unpinnedLocaleCalls('x\nnew Intl.NumberFormat(loc)')).toEqual([2])
    expect(unpinnedLocaleCalls('d.toLocaleDateString ()')).toEqual([1])
    expect(unpinnedLocaleCalls('d?.toLocaleString?.()')).toEqual([1])
    expect(unpinnedLocaleCalls('n.toLocaleString(`${navigator.language}`)')).toEqual([1])
    expect(unpinnedLocaleCalls('new Intl.DisplayNames(undefined, {})')).toEqual([1])
    expect(unpinnedLocaleCalls('a.code.localeCompare(b.code)')).toEqual([1])
    expect(unpinnedLocaleCalls('a.localeCompare(String(b), undefined, { numeric: true })')).toEqual([1])
    expect(unpinnedLocaleCalls("formatMonthWords(loc, { month: 'short' }, t)")).toEqual([1])
  })
  it('passes a named locale, a zone read, a comment, and a reasoned exception', () => {
    expect(unpinnedLocaleCalls("n.toLocaleString('en-US')")).toEqual([])
    expect(unpinnedLocaleCalls("new Intl.DateTimeFormat(\n  'en-GB', {})")).toEqual([])
    expect(unpinnedLocaleCalls('n.toLocaleString(`en-US`)')).toEqual([])
    expect(unpinnedLocaleCalls("a.localeCompare(String(b), 'en', { numeric: true })")).toEqual([])
    expect(unpinnedLocaleCalls("formatMonthWords('en-GB', { month: 'short' }, t)")).toEqual([])
    expect(unpinnedLocaleCalls('Intl.DateTimeFormat().resolvedOptions().timeZone')).toEqual([])
    expect(unpinnedLocaleCalls('export function formatMonthWords(\n  locale: string,\n) {}')).toEqual([])
    expect(unpinnedLocaleCalls(' * `n.toLocaleString()` prints the runtime locale')).toEqual([])
    expect(unpinnedLocaleCalls('// locale-ok: the caller names it\nnew Intl.DateTimeFormat(locale)')).toEqual([])
  })
})

describe('every Intl, toLocale*String, localeCompare and formatMonthWords call names its locale (#746)', () => {
  it('has none in app/ or shared/ that use the runtime locale', () => {
    const offenders: string[] = []
    for (const dir of DIRS) {
      for (const file of walk(dir)) {
        for (const line of unpinnedLocaleCalls(readFileSync(file, 'utf8'))) {
          offenders.push(`${relative(ROOT, file)}:${line}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
