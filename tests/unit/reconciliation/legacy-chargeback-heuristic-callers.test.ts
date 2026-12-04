// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')
const SCANNED_DIRS = ['server', 'shared', 'app', 'lib']
const LEGACY_MODULE = join('server', 'reconciliation', 'legacy-chargeback-heuristic.ts')
const MODULE_REFERENCE = /['"][^'"]*legacy-chargeback-heuristic['"]/
const ALLOWED_CALLERS = [join('server', 'governance', 'verdict.ts'), join('server', 'governance', 'cutover.ts')]

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (name === 'node_modules' || name === '.nuxt' || name === '.output') return []
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.(ts|vue|mjs|js)$/.test(name) ? [full] : []
  })
}

function scannedFiles(): string[] {
  return SCANNED_DIRS.flatMap((d) => sourceFiles(join(ROOT, d))).map((f) => relative(ROOT, f))
}

function referencingFiles(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  return files
    .filter((f) => f.path !== LEGACY_MODULE)
    .filter((f) => MODULE_REFERENCE.test(f.text))
    .map((f) => f.path)
    .sort()
}

describe('the legacy chargeback heuristic stays behind the governance verdict', () => {
  it('is referenced only by the governance verdict and its cutover check', () => {
    const files = scannedFiles().map((path) => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }))
    expect(referencingFiles(files)).toEqual([...ALLOWED_CALLERS].sort())
  })

  it('an import from any other file is flagged (negative control)', () => {
    const files = [
      { path: join('server', 'governance', 'verdict.ts'), text: "import { h } from '../reconciliation/legacy-chargeback-heuristic'" },
      { path: join('shared', 'identity', 'email.ts'), text: "import { h } from '../../server/reconciliation/legacy-chargeback-heuristic'" },
      { path: join('server', 'usage', 'unrelated.ts'), text: "import { x } from './chargeback'" },
    ]
    expect(referencingFiles(files)).toEqual([join('server', 'governance', 'verdict.ts'), join('shared', 'identity', 'email.ts')].sort())
  })

  it('reads the source folders, including both allowed callers (the scan is live)', () => {
    const files = scannedFiles()
    expect(files.length).toBeGreaterThan(300)
    for (const caller of ALLOWED_CALLERS) expect(files).toContain(caller)
    expect(files).toContain(LEGACY_MODULE)
  })
})
