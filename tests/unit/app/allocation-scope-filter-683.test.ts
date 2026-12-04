import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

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

const SQL_RE = /\b(?:FROM|JOIN|UPDATE|INTO)\s+allocation\b/gi
const DRIZZLE_RE = /\.(?:from|update|insert|delete)\(\s*allocation\s*\)/g

function enclosingTemplate(src: string, at: number): string {
  const start = src.lastIndexOf('`', at)
  const end = src.indexOf('`', at)
  return src.slice(start < 0 ? at : start, end < 0 ? src.length : end)
}

export function unscopedAllocationReads(src: string): number[] {
  const lines: number[] = []
  const lineOf = (i: number) => src.slice(0, i).split('\n').length
  let m: RegExpExecArray | null
  SQL_RE.lastIndex = 0
  while ((m = SQL_RE.exec(src))) {
    const tpl = enclosingTemplate(src, m.index)
    const at = m.index - src.lastIndexOf('`', m.index)
    if (!/scope_type/i.test(tpl.slice(Math.max(0, at - 300), at + 500))) lines.push(lineOf(m.index))
  }
  DRIZZLE_RE.lastIndex = 0
  while ((m = DRIZZLE_RE.exec(src))) {
    if (!/scopeType|scope_type/.test(src.slice(m.index, m.index + 700))) lines.push(lineOf(m.index))
  }
  return lines
}

describe('allocation readers name their scope (#683)', () => {
  it('flags a statement that touches allocation with no scope_type (negative control)', () => {
    expect(unscopedAllocationReads('sql`SELECT 1 FROM allocation WHERE id = 1`')).toEqual([1])
    expect(unscopedAllocationReads("sql`SELECT 1 FROM allocation WHERE scope_type = 'project'`")).toEqual([])
    expect(unscopedAllocationReads('db.update(allocation).set({ a: 1 }).where(eq(id, 1))')).toEqual([1])
  })

  const files = DIRS.flatMap((d) => walk(d))
  const sites = files.filter((f) => /\ballocation\b/.test(readFileSync(f, 'utf8')))

  it('reads the app, shared and server folders and finds the allocation statements (the scan is live)', () => {
    expect(files.length).toBeGreaterThan(500)
    expect(sites.length).toBeGreaterThan(5)
  })

  it('every server statement on allocation filters or writes scope_type', () => {
    const bad: string[] = []
    for (const file of files) {
      for (const line of unscopedAllocationReads(readFileSync(file, 'utf8'))) {
        bad.push(`${relative(ROOT, file)}:${line}`)
      }
    }
    expect(bad, 'add a scope_type predicate so company and unit budget rows never reach a project reader').toEqual([])
  })
})
