import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'

const ROOT = resolve(__dirname, '../../../..')
const WARNINGS = resolve(ROOT, 'server/reconciliation/run-warnings.ts')

function probedKeys(src: string): string[] {
  const keys = new Set<string>()
  for (const m of src.matchAll(/\bnum\(\s*'([A-Za-z0-9_]+)'\s*\)/g)) keys.add(m[1]!)
  for (const m of src.matchAll(/\br\[\s*'([A-Za-z0-9_]+)'\s*\]/g)) keys.add(m[1]!)
  return [...keys]
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) sources(p, out)
    else if (name.endsWith('.ts')) out.push(p)
  }
  return out
}

describe('deriveRunWarnings probes are wired to a real producer', () => {
  const src = readFileSync(WARNINGS, 'utf8')
  const keys = probedKeys(src)

  it('finds the probes (guards against the extractor silently matching nothing)', () => {
    expect(keys.length).toBeGreaterThanOrEqual(6)
    expect(keys).toContain('scopesErrored')
  })

  it('the producer rule accepts real mutations and rejects a zero-initialised local', () => {
    const producesKey = (source: string, key = 'someCounter') => {
      const propMutation = new RegExp(`\\.${key}\\s*(\\+\\+|\\+=|=[^=])`)
      const localMutation = new RegExp(`(^|[^\\w.])${key}\\s*(\\+\\+|\\+=)`, 'm')
      return propMutation.test(source) || localMutation.test(source)
    }
    expect(producesKey('result.someCounter += 1')).toBe(true)
    expect(producesKey('result.someCounter = total')).toBe(true)
    expect(producesKey('let someCounter = 0\nsomeCounter += 1')).toBe(true)
    expect(producesKey('let someCounter = 0\nsomeCounter++')).toBe(true)
    expect(producesKey('let someCounter = 0\nreturn { someCounter }')).toBe(false)
    expect(producesKey('interface R { someCounter: number }')).toBe(false)
    expect(producesKey('const r = { someCounter: 0 }')).toBe(false)
    expect(producesKey('if (bill.someCounter > 0) log()')).toBe(false)
  })

  it.each(probedKeys(readFileSync(WARNINGS, 'utf8')))(
    'key %s is assigned by at least one worker/reconciliation producer',
    (key) => {
      //
      const propMutation = new RegExp(`\\.${key}\\s*(\\+\\+|\\+=|=[^=])`)
      const localMutation = new RegExp(`(^|[^\\w.])${key}\\s*(\\+\\+|\\+=)`, 'm')
      const producers = [
        ...sources(resolve(ROOT, 'server/workers')),
        ...sources(resolve(ROOT, 'server/reconciliation')),
      ].filter((f) => {
        if (f === WARNINGS) return false
        const text = readFileSync(f, 'utf8')
        return propMutation.test(text) || localMutation.test(text)
      })

      expect(
        producers.length,
        `deriveRunWarnings probes '${key}' but no worker or reconciliation source assigns it. ` +
          `A probe with no producer is a warning badge that can never light up.`,
      ).toBeGreaterThan(0)
    },
  )
})
