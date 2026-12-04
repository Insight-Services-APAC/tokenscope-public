// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const DIRS = ['server', 'drizzle', 'shared', 'tools'].map((d) => join(ROOT, d))

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules' && name !== 'migrations') walk(p, out)
    } else if (/\.(ts|mjs)$/.test(name)) out.push(p)
  }
  return out
}

// why(provider): drizzle makes the date, timestamp and numeric array serializers a pass-through; postgres 4 cannot encode it.
const BARE = /\$\{[^}]*\}(?:::(?:date|timestamp|timestamptz|numeric)\[\]|::_(?:date|timestamp|timestamptz|numeric)\b|\s+AS\s+(?:date|timestamp|timestamptz|numeric)\[\])/gi
const TEXT_CAST = /\$\{[^}]*\}::text\[\]::(date|timestamp|timestamptz|numeric)\[\]/g

function bareArrayParams(src: string): string[] {
  return [...src.matchAll(BARE)].map((m) => m[0])
}

const files = walk(DIRS[0]!).concat(...DIRS.slice(1).map((d) => walk(d)))

describe('a date, timestamp or numeric array parameter is sent as text[] and cast', () => {
  it('no source passes one without the text[] cast', () => {
    const hits = files.flatMap((f) => bareArrayParams(readFileSync(f, 'utf8')).map((h) => `${relative(ROOT, f)}: ${h}`))
    expect(hits).toEqual([])
  })

  it('a bare date[] parameter is flagged, the text[] form is not (negative control)', () => {
    expect(bareArrayParams('WHERE day = ANY(${sql.param(days)}::date[])')).toHaveLength(1)
    expect(bareArrayParams('WHERE at = ANY(${ats}::timestamptz[])')).toHaveLength(1)
    expect(bareArrayParams('WHERE day = ANY(${days}::_date)')).toHaveLength(1)
    expect(bareArrayParams('WHERE day = ANY(CAST(${days} AS date[]))')).toHaveLength(1)
    expect(bareArrayParams('WHERE day = ANY(${sql.param(days)}::text[]::date[])')).toHaveLength(0)
  })

  it('finds the source and the casts it already fixed (the scan is live)', () => {
    expect(files.length).toBeGreaterThan(200)
    const fixed = files.reduce((n, f) => n + [...readFileSync(f, 'utf8').matchAll(TEXT_CAST)].length, 0)
    expect(fixed).toBeGreaterThanOrEqual(2)
  })
})
