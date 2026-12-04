import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, basename, dirname } from 'node:path'

const APP = resolve(process.cwd(), 'app', 'components')

function indexVueFiles(dir: string, out = new Map<string, string[]>()): Map<string, string[]> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      indexVueFiles(full, out)
    } else if (entry.endsWith('.vue')) {
      const name = basename(entry, '.vue')
      out.set(name, [...(out.get(name) ?? []), full])
    }
  }
  return out
}

const INDEX = indexVueFiles(APP)

function resolveTag(tag: string, fromDir: string): string | null {
  const pick = (name: string): string | null => {
    const hits = INDEX.get(name)
    if (!hits?.length) return null
    if (hits.length === 1) return hits[0]!
    const local = hits.filter((h) => dirname(h) === fromDir)
    return local.length === 1 ? local[0]! : null
  }
  const direct = pick(tag)
  if (direct) return direct
  const parts = tag.match(/[A-Z][a-z0-9]*/g) ?? []
  for (let i = 1; i < parts.length; i++) {
    const hit = pick(parts.slice(i).join(''))
    if (hit) return hit
  }
  return null
}

export interface ScopeTree {
  files: string[]
  components: Set<string>
  source: string
}

export function scopeTree(rootBasename: string, stopAt: string[] = []): ScopeTree {
  const rootPaths = INDEX.get(rootBasename)
  if (!rootPaths) throw new Error(`scope root not found: ${rootBasename}.vue`)
  const stop = new Set(stopAt)
  const seen = new Set<string>()
  const queue = [rootPaths[0]!]
  const files: string[] = []

  while (queue.length) {
    const file = queue.shift()!
    if (seen.has(file)) continue
    seen.add(file)
    files.push(file)
    const src = readFileSync(file, 'utf8')

    for (const m of src.matchAll(/from\s+['"](\.[^'"]+\.vue)['"]/g)) {
      const target = resolve(dirname(file), m[1]!)
      if (!stop.has(basename(target, '.vue'))) queue.push(target)
    }
    for (const m of src.matchAll(/<([A-Z][A-Za-z0-9]*)[\s/>]/g)) {
      const tag = m[1]!
      if (stop.has(tag)) continue
      const target = resolveTag(tag, dirname(file))
      if (target) queue.push(target)
    }
  }

  return {
    files,
    components: new Set(files.map((f) => basename(f, '.vue'))),
    source: files.map((f) => readFileSync(f, 'utf8')).join('\n'),
  }
}

export const SCOPE_ROOTS: Record<string, { root: string; stopAt?: string[] }> = {
  across: { root: 'ScopeAcrossRegionsView' },
  region: { root: 'ScopeRegionalView', stopAt: ['ScopeAcrossRegions', 'ScopeAcrossRegionsView'] },
  cc: { root: 'ScopeCostCentreView' },
  finance: { root: 'ScopeFinanceView' },
}
