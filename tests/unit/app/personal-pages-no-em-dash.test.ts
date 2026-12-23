// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'vue/compiler-sfc'
import ts from 'typescript'

const PAGES = [
  'app/pages/index.vue',
  'app/pages/usage/index.vue',
  'app/pages/projects/index.vue',
  'app/pages/account.vue',
  'app/pages/projects/[code].vue',
  'app/pages/projects/new.vue',
  'app/pages/projects/request.vue',
  'app/pages/usage/playbook.vue',
  'app/pages/inbox.vue',
  'app/pages/help.vue',
  'app/pages/allocations/index.vue',
  'app/pages/allocations/[id].vue',
]
const COMPONENT_DIRS = ['home', 'usage', 'me', 'account', 'activity', 'projects', 'ui', 'charts', 'inbox', 'allocator']
const COMPONENTS: string[] = ['app/components/reporting/CoverageMarker.vue']

function personalFiles(): string[] {
  const inDirs = COMPONENT_DIRS.flatMap((d) =>
    readdirSync(join('app/components', d))
      .filter((f) => f.endsWith('.vue'))
      .map((f) => join('app/components', d, f)),
  )
  return [...PAGES, ...COMPONENTS, ...inDirs]
}

function stripBetween(text: string, open: string, close: string): string {
  let out = text
  for (let at = out.indexOf(open); at !== -1; at = out.indexOf(open)) {
    const end = out.indexOf(close, at + open.length)
    out = end === -1 ? out.slice(0, at) : out.slice(0, at) + out.slice(end + close.length)
  }
  return out
}

const isLoneMark = (t: string) => t === '—' || !t.replaceAll("'—'", '').includes('—')

export function renderedEmDashes(source: string): string[] {
  const out: string[] = []
  const { descriptor } = parse(source)
  const template = stripBetween(`<root>${descriptor.template?.content ?? ''}</root>`, '<!--', '-->')
  const TAG = String.raw`<(?:[^<>"']|"[^"]*"|'[^']*')*>`
  for (const m of template.matchAll(new RegExp(String.raw`(?<=(${TAG}))([^<>]*—[^<>]*)(?=(<\/?))`, 'g'))) {
    const t = m[2]!.trim()
    const wholeElement = !m[1]!.startsWith('</') && m[3] === '</'
    const inSentence = !isLoneMark(t) || (t === '—' && !wholeElement)
    if (inSentence) out.push(t)
  }
  for (const m of template.matchAll(/[:\w@-]+="([^"]*—[^"]*)"/g)) {
    if (m[1] !== '—' && !m[1]!.includes("'—'")) out.push(m[1]!)
  }
  out.push(...scriptEmDashes(descriptor.scriptSetup?.content ?? descriptor.script?.content ?? ''))
  return out
}

export function scriptEmDashes(source: string): string[] {
  const out: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) {
      if (node.text.includes('—') && node.text !== '—') out.push(node.text)
    } else if (ts.isTemplateLiteralToken(node) && node.text.includes('—')) {
      out.push(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true))
  return out
}

describe('no em dash in a sentence on the personal pages and the pages around them (#603, #634)', () => {
  for (const file of personalFiles()) {
    it(file, () => {
      expect(renderedEmDashes(readFileSync(file, 'utf8'))).toEqual([])
    })
  }

  for (const file of [
    'shared/oauth-scopes.ts',
    'server/usage/insights.ts',
    'server/notifications/project-lifecycle.ts',
    'server/workers/went-silent.ts',
    'server/workers/attribution-gap.ts',
    'server/workers/budget-alert.ts',
    'server/workers/velocity-watch.ts',
    'server/workers/reconciliation.ts',
  ]) {
    it(file, () => {
      expect(scriptEmDashes(readFileSync(file, 'utf8'))).toEqual([])
    })
  }

  it('finds a new em dash in a TypeScript string, not in its comments', () => {
    expect(scriptEmDashes("const a = 'one — two'")).toHaveLength(1)
    expect(scriptEmDashes('const a = `one — ${b}`')).toHaveLength(1)
    expect(scriptEmDashes('const a = `${b}\n  over the days — two`')).toHaveLength(1)
    expect(scriptEmDashes('const a = `${b} — ${c}`')).toHaveLength(1)
    expect(scriptEmDashes("const a = x ?? '—'")).toEqual([])
    expect(scriptEmDashes('// one — two\n/* one — two */\nconst a = 1')).toEqual([])
  })

  it('finds a new em dash in template text, an attribute and a script string', () => {
    const sfc = (body: string, script = '') => `<script setup>${script}</script>\n<template>${body}</template>`
    expect(renderedEmDashes(sfc('<p>one — two</p>'))).toHaveLength(1)
    expect(renderedEmDashes(sfc('<p><b>$1</b> — <b>$2</b> is over</p>'))).toHaveLength(1)
    expect(renderedEmDashes(sfc('<p v-if="count > 0">one — two</p>'))).toHaveLength(1)
    expect(renderedEmDashes(sfc('<td v-if="n > 0">—</td>'))).toEqual([])
    expect(renderedEmDashes(sfc('<p title="one — two" />'))).toHaveLength(1)
    expect(renderedEmDashes(sfc('<p />', "const a = 'one — two'"))).toHaveLength(1)
  })

  it('allows the empty-cell mark and comments', () => {
    const sfc = (body: string, script = '') => `<script setup>${script}</script>\n<template>${body}</template>`
    expect(renderedEmDashes(sfc('<td>—</td>'))).toEqual([])
    expect(renderedEmDashes(sfc("<td>{{ x ?? '—' }}</td>"))).toEqual([])
    expect(renderedEmDashes(sfc('<!-- one — two --><p />', "// one — two\nconst a = '—'"))).toEqual([])
  })
})
