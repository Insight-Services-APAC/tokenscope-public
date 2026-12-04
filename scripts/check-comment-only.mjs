#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import ts from 'typescript'
import { parse as parseSfc } from '@vue/compiler-sfc'
import {
  LINE_EXT,
  SCRIPT_EXT,
  hashCommentLines,
  isDirectiveComment,
  isSqlTemplate,
  lexComments,
  scriptKind,
  scriptKindOf,
  stripComments,
  templateText,
  tidy,
} from './lib/comment-scan.mjs'

const isProse = (file) => file === 'quality-baseline.json' || (file.startsWith('docs/') && file.endsWith('.md'))

const nonWs = (s) => s.replace(/\s+/g, '').length

// why(invariant): a directive acts on the code beside it, so each one is compared with the amount of code before it; moving it between statements is a change.
function anchored(text, ranges, at = '') {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  const out = []
  let commentChars = 0
  for (const [start, end] of sorted) {
    const raw = text.slice(start, end)
    if (isDirectiveComment(raw)) out.push(`${raw.trim()} @${at}${nonWs(text.slice(0, start)) - commentChars}`)
    commentChars += nonWs(raw)
  }
  return out
}

const spansOf = (text, lang) => lexComments(text, lang).map((c) => [c.start, c.end])

function script(text, kind) {
  const sf = ts.createSourceFile('x', text, ts.ScriptTarget.Latest, true, kind)
  const tokens = []
  const starts = []
  const comments = new Map()
  const addComments = (ranges) => {
    for (const r of ranges ?? []) comments.set(r.pos, text.slice(r.pos, r.end))
  }
  const sqlDirectives = []
  const walk = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return
    addComments(ts.getLeadingCommentRanges(text, node.pos))
    addComments(ts.getTrailingCommentRanges(text, node.end))
    if ((ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) && isSqlTemplate(node, sf)) {
      const body = templateText(node, sf)
      sqlDirectives.push(...anchored(body, spansOf(body, 'sql'), `sql${tokens.length}:`))
      starts.push(node.getStart(sf), node.getStart(sf))
      tokens.push('`sql`', tidy(stripComments(body, 'sql')))
      if (ts.isTemplateExpression(node)) for (const span of node.templateSpans) walk(span.expression)
      return
    }
    const kids = node.getChildren(sf)
    if (kids.length) return kids.forEach(walk)
    if (node.kind === ts.SyntaxKind.EndOfFileToken) return
    starts.push(node.getStart(sf))
    tokens.push(node.getText(sf))
  }
  walk(sf)
  const before = (pos) => starts.filter((s) => s < pos).length
  const directives = [...comments.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, c]) => isDirectiveComment(c))
    .map(([pos, c]) => `${c.trim()} @${before(pos)}`)
  return { code: tokens.join('\n'), directives: [...directives, ...sqlDirectives] }
}

function removeRanges(text, ranges) {
  let out = ''
  let at = 0
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    out += text.slice(at, start)
    at = end
  }
  return out + text.slice(at)
}

function vue(text) {
  const { descriptor, errors } = parseSfc(text)
  if (errors.length) throw new Error(`vue parse: ${errors[0].message ?? errors[0]}`)
  const parts = []
  const directives = []
  for (const block of [descriptor.script, descriptor.scriptSetup]) {
    if (!block) {
      parts.push('')
      continue
    }
    const s = script(block.content, scriptKindOf(block.lang))
    parts.push(JSON.stringify(block.attrs), s.code)
    directives.push(...s.directives.map((d) => `${block.setup ? 'setup' : 'script'}:${d}`))
  }
  const tpl = descriptor.template
  if (tpl) {
    const ranges = []
    const collect = (node) => {
      if (node.type === 3) ranges.push([node.loc.start.offset, node.loc.end.offset])
      for (const child of node.children ?? []) collect(child)
      for (const branch of node.branches ?? []) collect(branch)
    }
    if (tpl.ast) collect(tpl.ast)
    const start = tpl.loc.start.offset
    const inner = ranges.map(([a, b]) => [a - start, b - start])
    const tplText = text.slice(start, tpl.loc.end.offset)
    parts.push(JSON.stringify(tpl.attrs), tidy(removeRanges(tplText, inner)))
    directives.push(...anchored(tplText, inner, 'template:'))
  } else parts.push('')
  for (const [n, st] of descriptor.styles.entries()) {
    const lang = st.lang ?? 'css'
    parts.push(JSON.stringify(st.attrs), lang === 'css' ? tidy(stripComments(st.content, 'css')) : st.content)
    if (lang === 'css') directives.push(...anchored(st.content, spansOf(st.content, 'css'), `style${n}:`))
  }
  for (const block of descriptor.customBlocks) parts.push(block.type, JSON.stringify(block.attrs), block.content)
  return { code: parts.join('\n---\n'), directives }
}

function hashLines(text, ext) {
  const comments = hashCommentLines(text, ext)
  const lines = text.split('\n')
  const directives = []
  let code = 0
  lines.forEach((l, i) => {
    if (!comments.has(i)) code += l.trim() ? 1 : 0
    else if (isDirectiveComment(l)) directives.push(`${l.trim()} @${code}`)
  })
  return { code: tidy(lines.filter((_, i) => !comments.has(i)).join('\n')), directives }
}

export function essence(file, text) {
  const ext = extname(file)
  if (SCRIPT_EXT.has(ext)) return script(text, scriptKind(ext))
  if (ext === '.vue') return vue(text)
  if (ext === '.css' || ext === '.sql') {
    const lang = ext.slice(1)
    return { code: tidy(stripComments(text, lang)), directives: anchored(text, spansOf(text, lang)) }
  }
  if (LINE_EXT.has(ext)) return hashLines(text, ext)
  return { code: text, directives: [] }
}

export function compare(file, before, after) {
  if (isProse(file)) return null
  if (before === null) return 'new file'
  if (after === null) return 'deleted file'
  if (file.startsWith('drizzle/migrations/')) return 'an applied migration (never edited)'
  let a, b
  try {
    a = essence(file, before)
    b = essence(file, after)
  } catch (err) {
    return `could not parse: ${err.message}`
  }
  if (a.code !== b.code) return 'code changed'
  if (a.directives.join('\n') !== b.directives.join('\n')) return 'a directive comment changed'
  return null
}

function main() {
  const args = process.argv.slice(2)
  const i = args.indexOf('--base')
  const base = i >= 0 ? args[i + 1] : 'origin/main'
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const changed = execFileSync('git', ['diff', '--name-only', base], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  const bad = []
  for (const file of [...changed, ...untracked]) {
    const inBase = spawnSync('git', ['cat-file', '-e', `${base}:${file}`], { cwd: root }).status === 0
    const before = inBase ? execFileSync('git', ['show', `${base}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }) : null
    const after = existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null
    const why = compare(file, before, after)
    if (why) bad.push(`${file}: ${why}`)
  }
  if (bad.length) {
    console.error(`Not comment-only (${bad.length} of ${changed.length + untracked.length} files):\n  ${bad.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`Comment-only: ${changed.length + untracked.length} file(s) differ from ${base} in comments alone.`)
}

if (import.meta.url === `file://${process.argv[1]}`) main()
