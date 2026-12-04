#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parse } from 'vue/compiler-sfc'

const ROOT = process.cwd()
const APP = join(ROOT, 'app')

const VUE_BUILTINS = ['Transition', 'TransitionGroup', 'KeepAlive', 'Teleport', 'Suspense', 'Component', 'RouterView', 'RouterLink']
const NUXT_GLOBALS = new Set([
  'NuxtPage', 'NuxtLayout', 'NuxtLink', 'NuxtLoadingIndicator', 'NuxtErrorBoundary', 'NuxtRouteAnnouncer',
  'NuxtWelcome', 'NuxtIsland', 'NuxtTime', 'ClientOnly', 'DevOnly', 'ServerPlaceholder',
  'Head', 'Html', 'Body', 'Title', 'Meta', 'Link', 'Style', 'Base', 'NoScript',
  'Icon', 'VChart',
])
const GLOBALS = new Set([...VUE_BUILTINS, ...NUXT_GLOBALS])

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

const pascal = (s) => s.split(/[-_.]/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('')

function nuxtName(relPath) {
  const parts = relPath.replace(/(\.(client|server))?\.vue$/, '').split('/')
  const file = parts.pop()
  const prefix = parts.map(pascal)
  if (file.toLowerCase() === 'index') return prefix.join('') || 'Index'
  const base = pascal(file)
  for (let k = prefix.length; k > 0; k--) {
    if (base.startsWith(prefix.slice(prefix.length - k).join(''))) return prefix.slice(0, prefix.length - k).join('') + base
  }
  return prefix.join('') + base
}

const components = new Set(
  walk(join(APP, 'components'))
    .filter((f) => f.endsWith('.vue'))
    .map((f) => nuxtName(relative(join(APP, 'components'), f).split(sep).join('/'))),
)
const uiDir = join(ROOT, 'node_modules/@nuxt/ui/dist/runtime/components')
for (const f of existsSync(uiDir) ? readdirSync(uiDir) : []) {
  if (/^[A-Z][A-Za-z0-9]*\.vue$/.test(f)) components.add('U' + f.replace(/\.vue$/, ''))
}

const blank = (m) => m.replace(/[^\n]/g, ' ')
const findings = []
for (const file of walk(APP).filter((f) => f.endsWith('.vue'))) {
  const src = readFileSync(file, 'utf8')
  const { descriptor } = parse(src, { filename: file })
  if (!descriptor.template) continue
  const script = [descriptor.script, descriptor.scriptSetup]
    .map((b) => b?.content ?? '')
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ' ')
  const template = descriptor.template.content.replace(/<!--[\s\S]*?-->/g, blank)
  const firstLine = descriptor.template.loc.start.line
  const imported = new Set()
  for (const m of script.matchAll(/^\s*import\s+(?!type\s)([A-Za-z0-9_$]+)?\s*,?\s*(?:\{([^}]*)\})?\s*from/gm)) {
    if (m[1]) imported.add(m[1])
    for (const n of (m[2] ?? '').split(',')) {
      if (/^\s*type\s/.test(n)) continue
      const local = n.trim().split(/\s+as\s+/).pop()
      if (local) imported.add(local)
    }
  }
  const resolves = (name) => components.has(name) || imported.has(name) || GLOBALS.has(name)
  template.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/<([A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?=[\s/>])/g)) {
      const raw = m[1]
      const name = raw.includes('-') ? pascal(raw) : raw
      if (resolves(name) || (name.startsWith('Lazy') && (components.has(name.slice(4)) || NUXT_GLOBALS.has(name.slice(4))))) continue
      findings.push(`${relative(ROOT, file)}:${firstLine + i}  <${raw}> names no component`)
    }
  })
}

if (findings.length) {
  console.error(`Unresolved components (issue 747): ${findings.length}\n` + findings.join('\n'))
  process.exit(1)
}
console.log('check-unresolved-components: every component tag resolves')
