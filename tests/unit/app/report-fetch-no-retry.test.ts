// @vitest-environment node
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const ROOT = process.cwd()

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) out.push(...walk(p))
    else if (/\.(vue|ts)$/.test(name)) out.push(p)
  }
  return out
}

const CALL_RE = /(?:useFetch|\$fetch)\s*(?:<[^>]*>)?\s*\(\s*[`'"][^`'"]*\/api\/v1\/reports/g

describe('report fetches never auto-retry (T7 / plan D9)', () => {
  it('every /api/v1/reports fetch call site carries retry: false', () => {
    const offenders: string[] = []
    let sites = 0
    for (const file of walk(join(ROOT, 'app'))) {
      const src = readFileSync(file, 'utf8')
      for (const m of src.matchAll(CALL_RE)) {
        sites++
        const window = src.slice(m.index!, m.index! + 800)
        if (!/retry:\s*false/.test(window)) {
          const line = src.slice(0, m.index!).split('\n').length
          offenders.push(`${file.replace(ROOT + '/', '')}:${line}`)
        }
      }
    }
    expect(sites).toBeGreaterThanOrEqual(17)
    expect(offenders, 'report fetches missing retry: false').toEqual([])
  })
})
