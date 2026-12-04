import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')
const APP = join(ROOT, 'app')

const ALLOWED: Record<string, string> = {
  'app/composables/useFormat.ts': 'the shared formatters themselves',
}

const DATE_OPTION = /\b(month|day|year|hour|minute|second|weekday|dateStyle|timeStyle)\s*:/
const UTC_OPTION = /timeZone\s*:\s*['"]UTC['"]/

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(vue|ts)$/.test(name)) out.push(p)
  }
  return out
}

function argsAt(src: string, open: number): string {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return src.slice(open + 1, i)
    }
  }
  return src.slice(open + 1)
}

function violations(src: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = []
  const re = /\.toLocale(Date|Time)?String\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1
    const args = argsAt(src, open)
    const lineStart = src.lastIndexOf('\n', m.index) + 1
    const receiver = src.slice(lineStart, m.index)
    const dateOnly = m[1] !== undefined
    const dateish = dateOnly || /new Date\(/.test(receiver) || DATE_OPTION.test(args)
    if (dateish && !UTC_OPTION.test(args)) {
      const line = src.slice(0, m.index).split('\n').length
      found.push({ line, text: src.slice(lineStart, src.indexOf('\n', m.index)).trim() })
    }
  }
  return found
}

describe('no browser-default date formatting under app/ (#633)', () => {
  it('every date goes through fmtInstant / fmtUtcDay, or is labelled in UTC', () => {
    const bad: string[] = []
    for (const f of walk(APP)) {
      const rel = relative(ROOT, f)
      if (ALLOWED[rel]) continue
      for (const v of violations(readFileSync(f, 'utf8'))) bad.push(`${rel}:${v.line}: ${v.text}`)
    }
    expect(bad).toEqual([])
  })

  it('catches the shapes it exists for, and lets numbers through', () => {
    expect(violations('x = new Date(v).toLocaleString()')).toHaveLength(1)
    expect(violations("x = new Date(v).toLocaleDateString(undefined, { month: 'short' })")).toHaveLength(1)
    expect(violations('x = d.toLocaleTimeString()')).toHaveLength(1)
    expect(violations("x = d.toLocaleString(undefined, {\n  month: 'long',\n  year: 'numeric',\n})")).toHaveLength(1)
    expect(violations("x = d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })")).toHaveLength(0)
    expect(violations("x = n.toLocaleString('en')")).toHaveLength(0)
    expect(violations('x = total.toLocaleString()')).toHaveLength(0)
    expect(violations('x = n.toLocaleString(undefined, { maximumFractionDigits: 1 })')).toHaveLength(0)
  })
})
