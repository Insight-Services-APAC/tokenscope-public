import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const APP = resolve(ROOT, 'app')

const RELATIVE_SHARED = /from\s+'(?:\.\.\/)+shared\//g

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
    else if (/\.(ts|vue)$/.test(entry)) out.push(full)
  }
  return out
}

describe('app -> shared imports use the #shared alias', () => {
  it('no file under app/ imports shared/ by relative path', () => {
    const offenders = sourceFiles(APP)
      .map((file) => ({ file, hits: readFileSync(file, 'utf8').match(RELATIVE_SHARED) }))
      .filter((r) => r.hits !== null)
      .map((r) => `${r.file.slice(ROOT.length + 1)} (${r.hits!.length})`)

    expect(offenders).toEqual([])
  })

  it('the pattern it guards actually matches a relative shared import', () => {
    expect("import { x } from '../../shared/reports/clock'".match(RELATIVE_SHARED)).toHaveLength(1)
    expect("import type { X } from '../../../shared/schemas/usage'".match(RELATIVE_SHARED)).toHaveLength(1)
    expect("import { x } from '#shared/reports/clock'".match(RELATIVE_SHARED)).toBeNull()
    expect("import { x } from './day-axis'".match(RELATIVE_SHARED)).toBeNull()
  })
})
