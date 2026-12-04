// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const DIRS = ['plugin/scripts', 'plugin/hooks', 'copilot-plugin/scripts', 'copilot-plugin/hooks']
const EXTS = ['.mjs', '.js', '.ts', '.sh']

function walk(dir: string): string[] {
  const abs = join(ROOT, dir)
  if (!existsSync(abs)) return []
  return readdirSync(abs).flatMap((name) => {
    const full = join(abs, name)
    if (statSync(full).isDirectory()) return walk(join(dir, name))
    return EXTS.some((e) => name.endsWith(e)) ? [join(dir, name)] : []
  })
}

function tempAssignments(src: string): string[] {
  const js = [...src.matchAll(/(?:const|let|var)\s+\w+\s*=\s*`[^`]*\.tmp\.[^`]*`/gs)].map((m) => m[0])
  const sh = [...src.matchAll(/^\s*\w+=.*\.tmp\..*$/gm)].map((m) => m[0])
  return [...new Set([...js, ...sh])]
}

describe('atomic-write temp names are unpredictable', () => {
  const files = DIRS.flatMap(walk)

  it('scans every configured directory, so a lost path cannot pass vacuously', () => {
    for (const d of DIRS) {
      expect(walk(d).length, `${d} contributed no files to the scan`).toBeGreaterThan(0)
    }
    expect(files.length).toBeGreaterThan(10)
  })

  it('finds the known temp-writing sites, so the matcher itself is not broken', () => {
    const total = files.reduce((n, rel) => n + tempAssignments(readFileSync(join(ROOT, rel), 'utf8')).length, 0)
    expect(total, 'the temp-name matcher found nothing; it has drifted').toBeGreaterThanOrEqual(6)
    const helper = readFileSync(join(ROOT, 'plugin/scripts/otel-headers-helper.sh'), 'utf8')
    expect(tempAssignments(helper).some((e) => e.includes('ACCESS_CACHE')), 'the shell matcher no longer sees the helper').toBe(true)
  })

  it('requires cryptographic randomness in every temp name, not just a pid', () => {
    const offenders: string[] = []
    for (const rel of files) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      for (const expr of tempAssignments(src)) {
        if (!/randomBytes\s*\(/.test(expr) && !/\bmktemp\b/.test(expr)) {
          offenders.push(`${rel}: ${expr.replace(/\s+/g, ' ').slice(0, 90)}`)
        }
      }
    }
    expect(offenders, 'add a randomBytes suffix, as writeDeviceStore does').toEqual([])
  })
})
