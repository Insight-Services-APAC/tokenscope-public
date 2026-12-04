#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { extname } from 'node:path'
import ts from 'typescript'
import { parse, compileScript, compileTemplate, compileStyle } from '@vue/compiler-sfc'
import { isSqlTemplate, stripComments, templateText, tidy } from './lib/comment-scan.mjs'

const SCRIPT_EXT = new Set(['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'])
const COMPILER = {
  removeComments: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  jsx: ts.JsxEmit.Preserve,
  isolatedModules: true,
}

function transpile(text, file) {
  const r = ts.transpileModule(text, { compilerOptions: COMPILER, fileName: file, reportDiagnostics: true })
  const errors = (r.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error)
  if (errors.length) throw new Error(ts.flattenDiagnosticMessageText(errors[0].messageText, ' '))
  return r.outputText
}

export function shape(code, file = 'x.jsx') {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX)
  const out = []
  const walk = (node) => {
    if ((ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) && isSqlTemplate(node, sf)) {
      out.push(`sql:${tidy(stripComments(templateText(node, sf), 'sql'))}`)
      if (ts.isTemplateExpression(node)) for (const span of node.templateSpans) walk(span.expression)
      return
    }
    const kids = node.getChildren(sf)
    if (!kids.length) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) out.push(`${node.kind}:${node.getText(sf)}`)
      return
    }
    out.push(`(${node.kind}`)
    kids.forEach(walk)
    out.push(')')
  }
  walk(sf)
  return out.join('\n')
}

function compiled(file, text) {
  if (extname(file) !== '.vue') return { code: [transpile(text, file)], other: '' }
  const { descriptor, errors } = parse(text, { filename: file })
  if (errors.length) throw new Error(`vue parse: ${errors[0].message ?? errors[0]}`)
  const blocks = [descriptor.script, descriptor.scriptSetup, descriptor.template, ...descriptor.styles]
  const attrs = blocks.map((b) => (b ? JSON.stringify(b.attrs) : '-')).join('\n')
  const scoped = descriptor.styles.some((s) => s.scoped)
  const code = []
  if (descriptor.script || descriptor.scriptSetup) {
    code.push(transpile(compileScript(descriptor, { id: 'x', inlineTemplate: false, isProd: true }).content, `${file}.ts`))
  }
  if (descriptor.template) {
    const t = compileTemplate({ source: descriptor.template.content, filename: file, id: 'x', scoped, isProd: true, compilerOptions: { comments: false } })
    if (t.errors.length) throw new Error(`vue template: ${t.errors[0].message ?? t.errors[0]}`)
    code.push(t.code)
  }
  const styles = descriptor.styles.map((st) => {
    const r = compileStyle({ source: st.content, filename: file, id: 'x', scoped: st.scoped, isProd: true })
    if (r.errors.length) throw new Error(`vue style: ${r.errors[0].message ?? r.errors[0]}`)
    return tidy(stripComments(r.code, 'css'))
  })
  const custom = descriptor.customBlocks.map((b) => b.type + JSON.stringify(b.attrs) + b.content)
  return { code, other: [attrs, ...styles, ...custom].join('\n----\n') }
}

export function classify(file, before, after) {
  const a = compiled(file, before)
  const b = compiled(file, after)
  if (a.other !== b.other || a.code.length !== b.code.length) return 'differs'
  if (a.code.every((c, i) => c === b.code[i])) return 'identical'
  return a.code.every((c, i) => shape(c) === shape(b.code[i])) ? 'same AST' : 'differs'
}

const show = (root, ref, file) =>
  spawnSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 256 << 20 })

function main() {
  const args = process.argv.slice(2)
  const i = args.indexOf('--base')
  const base = i >= 0 ? args[i + 1] : 'origin/main'
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const files = execFileSync('git', ['diff', '--name-only', '--no-renames', base, 'HEAD'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  const tally = { identical: [], 'same AST': [], differs: [], added: [], deleted: [], other: [] }
  for (const file of files) {
    const ext = extname(file)
    if (!SCRIPT_EXT.has(ext) && ext !== '.vue') {
      tally.other.push(file)
      continue
    }
    const before = show(root, base, file)
    const after = show(root, 'HEAD', file)
    if (before.status !== 0 && after.status === 0) {
      tally.added.push(file)
      continue
    }
    if (after.status !== 0) {
      tally.deleted.push(file)
      continue
    }
    let verdict
    try {
      if (before.error || after.error) throw before.error ?? after.error
      verdict = classify(file, before.stdout, after.stdout)
    } catch (err) {
      verdict = 'differs'
      console.error(`${file}: could not compile: ${err.message}`)
    }
    tally[verdict].push(file)
  }
  console.log(`Compiled with comments removed (TypeScript emit; Vue script, render function, styles and block attributes), ${base}..HEAD:`)
  console.log(`  ${tally.identical.length} files: compiled output byte-identical`)
  console.log(`  ${tally['same AST'].length} files: compiled output has the same syntax tree (SQL comments in sql templates removed first)`)
  console.log(`  ${tally.differs.length} files: differ`)
  console.log(`  ${tally.added.length} script or Vue files added, ${tally.deleted.length} deleted`)
  console.log(`  ${tally.other.length} other files (docs, JSON, SQL, shell): not compiled here`)
  for (const f of tally.differs) console.log(`  DIFFERS: ${f}`)
  for (const f of tally.added) console.log(`  ADDED: ${f}`)
  for (const f of tally.deleted) console.log(`  DELETED: ${f}`)
  const addedFails = tally.added.length && !args.includes('--allow-added')
  if (addedFails) console.log('  Added files fail the check; pass --allow-added when a PR adds tooling on purpose, and list them.')
  if (tally.differs.length || tally.deleted.length || addedFails) process.exit(1)
}

if (import.meta.url === `file://${process.argv[1]}`) main()
