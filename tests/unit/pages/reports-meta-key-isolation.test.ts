// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const KEY_RE = /key:\s*['"]reports-meta['"]/

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(vue|ts)$/.test(e)) out.push(p)
  }
  return out
}

function callsUsingKey(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(new RegExp(KEY_RE.source, 'g'))) {
    const start = src.lastIndexOf('useFetch', m.index!)
    if (start === -1) continue
    let depth = 0
    let end = -1
    for (let i = src.indexOf('(', start); i < src.length && i !== -1; i++) {
      const c = src[i]
      if (c === '(' || c === '{' || c === '[') depth++
      else if (c === ')' || c === '}' || c === ']') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    out.push(src.slice(start, end === -1 ? src.length : end + 1))
  }
  return out
}

describe("the shared 'reports-meta' fetch key", () => {
  it('is never resolved by a caller that may not fetch', () => {
    const offenders: string[] = []
    for (const path of walk(resolve(ROOT, 'app'))) {
      const src = readFileSync(path, 'utf8')
      if (!KEY_RE.test(src)) continue
      for (const call of callsUsingKey(src)) {
        const bad = ['default:', 'immediate:'].filter((o) => call.includes(o))
        if (bad.length) offenders.push(`${path.slice(ROOT.length + 1)} — ${bad.join(' + ')}`)
      }
    }
    expect(
      offenders,
      "A caller shares the shell's 'reports-meta' key AND may resolve it without fetching. " +
        'Give it its own key, or let it ride the shell request without a default/immediate.',
    ).toEqual([])
  })
})
