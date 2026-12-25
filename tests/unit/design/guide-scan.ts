import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

export const ROOT = join(__dirname, '../../..')

const PAGES = ['app/pages/index.vue', 'app/pages/usage/index.vue', 'app/pages/projects/index.vue', 'app/pages/projects/[code].vue']
const DIRS = ['app/components/kit', 'app/components/home', 'app/components/usage', 'app/components/me', 'app/components/sort']

export const UI_GUIDE = 'read docs/design/DESIGN-GUIDE.md and ask Veli'

export function walk(dir: string): string[] {
  const at = join(ROOT, dir)
  if (!existsSync(at)) return []
  return readdirSync(at).flatMap((name) => (statSync(join(at, name)).isDirectory() ? walk(`${dir}/${name}`) : [`${dir}/${name}`]))
}

export const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8')

export const personalFiles = (): string[] => [...PAGES.filter((f) => existsSync(join(ROOT, f))), ...DIRS.flatMap(walk)].filter((f) => /\.(vue|ts|css)$/.test(f))

export const withoutComments = (source: string): string =>
  source.replace(/<!--[\s\S]*?-->/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[\s;{}(),])\/\/.*$/gm, '$1')

export const countHex = (source: string): number => withoutComments(source).match(/(?<![&\w/])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi)?.length ?? 0

export const countEmDash = (source: string): number => withoutComments(source).match(/\u2014|&mdash;|&#8212;|\\u2014/g)?.length ?? 0

const CHART_PACKAGE = /^(echarts|vue-echarts|nuxt-echarts|zrender)($|\/)/
const REPORTING_CHARTS = 'app/components/reporting/charts/'

const pascal = (s: string): string => s.split(/[-_.]/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('')

// why(invariant): Nuxt registers components by folder and file name and composables by export name, so a chart can arrive with no import line.
export function nuxtName(path: string): string {
  const parts = path.replace(/(\.(client|server))?\.(vue|ts)$/, '').split('/')
  const file = parts.pop()!
  const prefix = parts.map(pascal)
  if (file.toLowerCase() === 'index') return prefix.join('') || 'Index'
  const base = pascal(file)
  for (let k = prefix.length; k > 0; k--) {
    if (base.startsWith(prefix.slice(prefix.length - k).join(''))) return prefix.slice(0, prefix.length - k).join('') + base
  }
  return prefix.join('') + base
}

export interface Repo {
  read: (file: string) => string
  exists: (file: string) => boolean
  components: Map<string, string>
  autoImports: Map<string, string>
}

export function repo(): Repo {
  const components = new Map(walk('app/components').filter((f) => /\.(vue|ts)$/.test(f)).map((f) => [nuxtName(f.slice('app/components/'.length)), f]))
  const autoImports = new Map<string, string>()
  for (const file of [...walk('app/composables'), ...walk('app/utils')]) {
    for (const m of read(file).matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w+)/gm)) autoImports.set(m[1]!, file)
  }
  return { read, exists: (f) => existsSync(join(ROOT, f)) && statSync(join(ROOT, f)).isFile(), components, autoImports }
}

function resolveImport(from: string, spec: string, r: Repo): string | null {
  const base = spec.startsWith('.')
    ? relative(ROOT, resolve(ROOT, dirname(from), spec)).split(sep).join('/')
    : spec.startsWith('~~/')
      ? spec.slice(3)
      : /^[~@]\//.test(spec)
        ? `app/${spec.slice(2)}`
        : spec.startsWith('#shared/')
          ? `shared/${spec.slice(8)}`
          : null
  if (base === null) return null
  return [base, `${base}.ts`, `${base}.vue`, `${base}/index.ts`].find((f) => r.exists(f)) ?? null
}

// why(invariant): returns the chain from the file to the first chart library it reaches, or null.
export function chartPath(start: string, r: Repo): string[] | null {
  const seen = new Set<string>()
  const visit = (file: string): string[] | null => {
    if (file.startsWith(REPORTING_CHARTS)) return [file]
    if (seen.has(file)) return null
    seen.add(file)
    const source = withoutComments(r.read(file))
    const next = new Set<string>()
    for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)) {
      const before = source.slice(0, m.index + 'import'.length)
      const start = [...before.matchAll(/\b(?:import|export)\b/g)].at(-1)?.index ?? 0
      if (/^(?:import|export)\s+type\s/.test(before.slice(start))) continue
      if (CHART_PACKAGE.test(m[1]!) || m[1]!.includes('reporting/charts/')) return [file, m[1]!]
      const target = resolveImport(file, m[1]!, r)
      if (target) next.add(target)
    }
    if (file.endsWith('.vue')) {
      for (const m of source.matchAll(/<([A-Za-z][\w-]*)/g)) {
        const tag = pascal(m[1]!).replace(/^Lazy/, '')
        if (tag === 'VChart') return [file, '<VChart>']
        const target = r.components.get(tag)
        if (target) next.add(target)
      }
    }
    for (const [name, target] of r.autoImports) if (target !== file && new RegExp(`\\b${name}\\b`).test(source)) next.add(target)
    for (const target of next) {
      const chain = visit(target)
      if (chain) return [file, ...chain]
    }
    return null
  }
  return visit(start)
}

export function ratchet(found: ReadonlyMap<string, number>, baseline: Readonly<Record<string, number>>, rule: string): string[] {
  const files = new Set([...found.keys(), ...Object.keys(baseline)])
  return [...files].sort().flatMap((file) => {
    const now = found.get(file) ?? 0
    const was = baseline[file] ?? 0
    if (now > was) return [`${file}: ${now - was} new. ${rule}`]
    if (now < was) return [`${file}: down to ${now}, lower it in design-guide-baseline.json`]
    return []
  })
}

export const unlisted = (pkg: { dependencies?: object; devDependencies?: object }, allowed: readonly string[]): string[] =>
  Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((name) => !allowed.includes(name))
