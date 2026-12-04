import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')
const USAGE = /usage_unit_daily|usage_rollup_daily|v_complete_usage|usage_session_daily/
const WRITER = 'server/billed/billed-unit-writer.ts'
// why(invariant): these two name tables only as lists (the retirement lock order and the proof table's objects), never in a statement that reads both, so they are named here and any other file that mixes still fails.
const TABLE_LISTS = ['server/usage/provider-lane-readers.ts', 'server/workers/archive-provider-lane.ts']

export function mixesLanes(text: string): boolean {
  return text.includes('billed_unit_daily') && USAGE.test(text)
}

export function sqlStatements(text: string): string[] {
  return [...text.matchAll(/sql(?:\.raw\()?`([^`]*)`/g)].map((m) => m[1]!)
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(p)
  }
  return out
}

describe('no reader adds usage and billed (issue 699, rule P8)', () => {
  const files = ['server', 'app', 'shared'].flatMap((d) => walk(join(ROOT, d)))
  const touching = files
    .map((f) => ({ rel: f.slice(ROOT.length + 1), text: readFileSync(f, 'utf8') }))
    .filter((f) => f.text.includes('billed_unit_daily'))

  it('flags a file that names a usage table beside billed_unit_daily (negative control)', () => {
    expect(mixesLanes('sql`SELECT * FROM billed_unit_daily b JOIN usage_unit_daily u USING (day)`')).toBe(true)
    expect(mixesLanes('sql`SELECT * FROM billed_unit_daily`')).toBe(false)
    const listed = "const ORDER = ['billed_unit_daily', 'usage_rollup_daily']\nawait tx.execute(sql`SELECT 1 FROM billed_unit_daily b JOIN usage_rollup_daily u USING (day)`)"
    expect(sqlStatements(listed).some(mixesLanes)).toBe(true)
    expect(sqlStatements("const ORDER = ['billed_unit_daily', 'usage_rollup_daily']").some(mixesLanes)).toBe(false)
  })

  it('finds the billed readers and writer (the scan is live)', () => {
    expect(files.length).toBeGreaterThan(500)
    expect(touching.map((f) => f.rel)).toEqual(
      expect.arrayContaining(['server/billed/billed-unit-reader.ts', WRITER]),
    )
  })

  it('only the writer, which derives Microsoft indicative rows, names a usage table beside the billed one', () => {
    const mixed = touching.filter((f) => mixesLanes(f.text)).map((f) => f.rel)
    expect(mixed.sort()).toEqual([WRITER, ...TABLE_LISTS].sort())
  })

  it('a SQL statement that reads billed_unit_daily never joins in a usage table', () => {
    for (const f of touching) {
      if (f.rel === WRITER) continue
      if (TABLE_LISTS.includes(f.rel)) {
        for (const q of sqlStatements(f.text)) expect(mixesLanes(q), `${f.rel}: ${q.slice(0, 120)}`).toBe(false)
        continue
      }
      expect(mixesLanes(f.text), f.rel).toBe(false)
    }
  })
})
