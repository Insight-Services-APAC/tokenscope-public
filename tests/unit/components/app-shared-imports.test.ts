// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const APP = join(ROOT, 'app')
const SHARED = join(ROOT, 'shared') + sep

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return sources(p)
    return /\.(ts|vue)$/.test(name) ? [p] : []
  })
}

const IMPORT_FROM = /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]*)['"]/g

function relativeSharedImports(file: string, text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(IMPORT_FROM)) {
    const target = resolve(dirname(file), m[1]!)
    if ((target + sep).startsWith(SHARED)) found.push(`${relative(ROOT, file)} -> ${m[1]}`)
  }
  return found
}

describe('app code reaches shared through #shared', () => {
  it('no file under app/ imports shared/ by a relative path', () => {
    const offenders = sources(APP).flatMap((file) => relativeSharedImports(file, readFileSync(file, 'utf8')))
    expect(offenders).toEqual([])
  })

  it('a relative import of shared/ from app/ is flagged (negative control)', () => {
    const file = join(APP, 'utils', 'fixture.ts')
    const text = "import { x } from '../../shared/reports/clock'\nimport { y } from '#shared/reports/clock'\n"
    expect(relativeSharedImports(file, text)).toEqual(['app/utils/fixture.ts -> ../../shared/reports/clock'])
  })

  it('reads the .ts and .vue files under app/ (the scan is live)', () => {
    const files = sources(APP)
    expect(files.filter((f) => f.endsWith('.vue')).length).toBeGreaterThan(50)
    expect(files.filter((f) => f.endsWith('.ts')).length).toBeGreaterThan(20)
  })
})
