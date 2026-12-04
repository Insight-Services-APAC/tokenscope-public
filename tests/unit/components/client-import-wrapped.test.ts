// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '../../..')

function vueFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return vueFiles(p)
    return name.endsWith('.vue') ? [p] : []
  })
}

function unwrappedClientUses(source: string): string[] {
  const imported = [...source.matchAll(/^import\s+([^'"]*?)\s+from\s+['"][^'"]+\.client\.vue['"]/gm)].flatMap((m) => {
    const clause = m[1]!.replace(/^type\s+/, '')
    if (/^type\b/.test(m[1]!)) return []
    const names: string[] = []
    const def = /^(\w+)/.exec(clause)
    if (def) names.push(def[1]!)
    for (const d of clause.matchAll(/\bdefault\s+as\s+(\w+)/g)) names.push(d[1]!)
    return names
  })
  const t0 = source.indexOf('<template>')
  if (t0 === -1) return []
  const template = source.slice(t0)
  const bad: string[] = []
  for (const name of imported) {
    for (const m of template.matchAll(new RegExp(`<${name}\\b`, 'g'))) {
      const before = template.slice(0, m.index).trimEnd()
      if (!/<ClientOnly(\s[^>]*)?>$/.test(before)) bad.push(name)
    }
  }
  return bad
}

describe('explicit .client.vue imports render inside <ClientOnly> (issue 746)', () => {
  it('the check finds an unwrapped use and accepts a wrapped one', () => {
    const imp = `<script setup lang="ts">\nimport Chart from './charts/Chart.client.vue'\n</script>\n`
    expect(unwrappedClientUses(`${imp}<template><div><Chart :a="1" /></div></template>`)).toEqual(['Chart'])
    expect(unwrappedClientUses(`${imp}<template><ClientOnly>\n  <Chart :a="1" />\n</ClientOnly></template>`)).toEqual([])
    expect(unwrappedClientUses(`${imp}<template><ClientOnly v-else-if="x">\n  <Chart />\n</ClientOnly></template>`)).toEqual([])
    const dq = `<script setup lang="ts">\nimport { default as Bar } from "./Bar.client.vue"\nimport type { T } from './Bar.client.vue'\n</script>\n`
    expect(unwrappedClientUses(`${dq}<template><Bar /></template>`)).toEqual(['Bar'])
  })

  it('every component and page wraps them', () => {
    const offenders = [...vueFiles(join(ROOT, 'app'))].flatMap((f) =>
      unwrappedClientUses(readFileSync(f, 'utf8')).map((name) => `${relative(ROOT, f)}: <${name}>`),
    )
    expect(offenders).toEqual([])
  })
})
