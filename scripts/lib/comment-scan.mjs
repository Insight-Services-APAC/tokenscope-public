import { extname } from 'node:path'
import ts from 'typescript'
import { parse as parseSfc } from '@vue/compiler-sfc'

export const WHY_TAGS = ['security', 'rls', 'rbac', 'provider', 'perf', 'invariant']
export const WHY_MAX_LINES = 3

export const SCRIPT_EXT = new Set(['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'])
export const LINE_EXT = new Set(['.sh', '.py', '.ps1'])
const WHY = new RegExp(`^why\\((?:${WHY_TAGS.join('|')})\\):\\s*\\S`)
const TRACKED_MARKER = new RegExp('^(?:' + ['TO' + 'DO', 'FIX' + 'ME', 'HA' + 'CK', 'X' + 'XX'].join('|') + ')\\(#\\d+\\)')
const DIRECTIVE_START =
  /^(?:eslint-(?:disable|enable)(?:-next-line|-line)?\b|eslint(?:-env)?\s+[@\w/-]+\s*:|@ts-(?:ignore|expect-error|nocheck|check)\b|<reference\b|(?:istanbul|c8|v8) ignore\b|@vite-ignore\b|webpack[A-Z]\w*\s*:|prettier-ignore\b|@jsx\b|[@#]__PURE__|(?:trust|homedir|absent|locale|lane-project)-ok\b|bounded-by:)/
const DIRECTIVE_ANYWHERE = /@(?:vitest|jest)-environment\b/
const HISTORY = /#\d+|\b20\d\d-\d\d(?:-\d\d)?\b|\bused to\b|\bpreviously\b|\bno longer\b|\bincident\b/i

export function commentScanExempt(file) {
  return file.startsWith('drizzle/migrations/') || /\.gen\.ts$/.test(file) || file.startsWith('docs/background/')
}

export function contentLines(raw) {
  return raw
    .replace(/^\s*(?:\/\*+|<!--)/, '')
    .replace(/(?:\*+\/|--!?>)\s*$/, '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:\/\/+|--|#|\*(?!\/))?\s?/, '').trim())
}

const isFreeLine = (l) => DIRECTIVE_START.test(l) || DIRECTIVE_ANYWHERE.test(l) || TRACKED_MARKER.test(l)

const BLOCK_DIRECTIVE = /^(?:globals?|exported)\s/

export function isDirectiveComment(raw) {
  const first = contentLines(raw).find(Boolean) ?? ''
  return DIRECTIVE_ANYWHERE.test(raw) || DIRECTIVE_START.test(first) || (raw.startsWith('/*') && BLOCK_DIRECTIVE.test(first))
}

export function isAllowedComment(raw) {
  return untaggedInBlock(raw, raw.split('\n').length) === 0
}

function untaggedInBlock(raw, lines) {
  const content = contentLines(raw).filter(Boolean)
  if (content.length === 0) return 0
  if (WHY.test(content[0]) && lines <= WHY_MAX_LINES && !content.some((l) => HISTORY.test(l))) return 0
  const free = content.filter(isFreeLine).length
  return Math.max(0, lines - free)
}

const DOLLAR_TAG = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y

export function lexComments(text, lang) {
  const spans = []
  const sql = lang === 'sql'
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const next = text[i + 1]
    if (c === "'" || c === '"') {
      const escapes = !sql || (c === "'" && /[Ee]/.test(text[i - 1] ?? '') && !/[A-Za-z0-9_]/.test(text[i - 2] ?? ''))
      i++
      while (i < text.length) {
        if (text[i] === '\\' && escapes) i += 2
        else if (sql && text[i] === c && text[i + 1] === c) i += 2
        else if (text[i] === c) break
        else i++
      }
      i++
    } else if (sql && c === '$') {
      DOLLAR_TAG.lastIndex = i
      const m = DOLLAR_TAG.exec(text)
      if (!m) {
        i++
        continue
      }
      const close = text.indexOf(m[0], i + m[0].length)
      i = close < 0 ? text.length : close + m[0].length
    } else if (sql && c === '-' && next === '-') {
      const nl = text.indexOf('\n', i)
      const end = nl < 0 ? text.length : nl
      spans.push({ start: i, end })
      i = end
    } else if (c === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2)
      const end = close < 0 ? text.length : close + 2
      spans.push({ start: i, end })
      i = end
    } else i++
  }
  return spans
}

export const tidy = (s) =>
  s
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .join('\n')

export function stripComments(text, lang) {
  let out = ''
  let at = 0
  for (const s of lexComments(text, lang)) {
    out += text.slice(at, s.start)
    const joins = /\S/.test(text[s.start - 1] ?? '') && /\S/.test(text[s.end] ?? '')
    if (joins) out += ' '
    at = s.end
  }
  return out + text.slice(at)
}

export function lexedComments(text, lang) {
  return lexComments(text, lang).map((s) => text.slice(s.start, s.end))
}

function countLexed(text, lang) {
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1)
  const lineOf = (pos) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  let total = 0
  let block = null
  const flush = () => {
    if (block) total += untaggedInBlock(block.raw.join('\n'), block.lines)
    block = null
  }
  for (const s of lexComments(text, lang)) {
    const raw = text.slice(s.start, s.end)
    const start = lineOf(s.start)
    const lines = raw.split('\n').length
    const wholeLine = !text.slice(lineStarts[start], s.start).trim()
    if (wholeLine && block?.wholeLine && raw.startsWith('--') && start === block.end + 1) {
      block.raw.push(raw)
      block.lines++
      block.end = start
      continue
    }
    flush()
    block = { raw: [raw], lines, end: start + lines - 1, wholeLine }
  }
  flush()
  return total
}

export function isSqlTemplate(node, sf) {
  const p = node.parent
  if (p && ts.isTaggedTemplateExpression(p)) return /(?:^|\.)sql$/.test(p.tag.getText(sf))
  if (p && ts.isCallExpression(p) && p.arguments[0] === node) return /(?:^|\.)(?:sql\.raw|unsafe)$/.test(p.expression.getText(sf))
  return false
}

export function templateText(node, sf) {
  const text = sf.text
  const cooked = (lit, raw) => lit.text ?? raw
  if (node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) return cooked(node, text.slice(node.getStart(sf) + 1, node.end - 1))
  const parts = [cooked(node.head, text.slice(node.head.getStart(sf) + 1, node.head.end - 2))]
  for (const span of node.templateSpans) {
    const lit = span.literal
    parts.push(cooked(lit, text.slice(lit.getStart(sf) + 1, lit.end - (lit.kind === ts.SyntaxKind.TemplateTail ? 1 : 2))))
  }
  return parts.join('\u0000')
}

const isTemplate = (node) => ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)

function countScript(text, kind) {
  const sf = ts.createSourceFile('x', text, ts.ScriptTarget.Latest, true, kind)
  const seen = new Map()
  const add = (ranges) => {
    for (const r of ranges ?? []) seen.set(r.pos, r)
  }
  let sqlTotal = 0
  const visit = (node) => {
    add(ts.getLeadingCommentRanges(text, node.pos))
    add(ts.getTrailingCommentRanges(text, node.end))
    if (isTemplate(node) && isSqlTemplate(node, sf)) sqlTotal += countLexed(templateText(node, sf), 'sql')
    for (const child of node.getChildren(sf)) visit(child)
  }
  visit(sf)
  if (text.startsWith('#!')) seen.delete(0)
  const comments = [...seen.values()].sort((a, b) => a.pos - b.pos)
  let total = 0
  let block = null
  const flush = () => {
    if (block) total += untaggedInBlock(block.raw.join('\n'), block.lines)
    block = null
  }
  for (const c of comments) {
    const raw = text.slice(c.pos, c.end)
    const start = sf.getLineAndCharacterOfPosition(c.pos).line
    const end = start + (raw.match(/\n/g)?.length ?? 0)
    const single = c.kind === ts.SyntaxKind.SingleLineCommentTrivia
    if (single && block?.single && start === block.end + 1) {
      block.raw.push(raw)
      block.lines += 1
      block.end = end
      continue
    }
    flush()
    block = { raw: [raw], lines: end - start + 1, end, single }
  }
  flush()
  return total + sqlTotal
}

// why(invariant): shell contexts nest ("$( '...' )"), so a quote is tracked on a stack; a '#' line is a comment only when no quote is innermost.
function shellContexts(line, stack, esc) {
  const st = [...stack]
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    const top = st.at(-1)
    if (top === "'") {
      if (c === "'") st.pop()
    } else if (top === '"') {
      if (c === esc) i++
      else if (c === '"') st.pop()
      else if (c === '$' && line[i + 1] === '(') {
        st.push('(')
        i++
      }
    } else {
      if (c === esc) i++
      else if (c === '#' && (i === 0 || /[\s(;]/.test(line[i - 1]))) break
      else if (c === "'" || c === '"') st.push(c)
      else if (c === '(') st.push('(')
      else if (c === ')' && top === '(') st.pop()
    }
  }
  return st
}

const inQuote = (stack) => stack.at(-1) === "'" || stack.at(-1) === '"'

export function hashCommentLines(text, ext) {
  const out = new Set()
  let heredoc = null
  let triple = null
  let stack = []
  const esc = ext === '.ps1' ? '`' : '\\'
  text.split('\n').forEach((line, i) => {
    if (inQuote(stack)) {
      stack = shellContexts(line, stack, esc)
      return
    }
    if (heredoc) {
      if (line.replace(/^\t+/, '') === heredoc) heredoc = null
      return
    }
    if (triple) {
      if (line.includes(triple)) triple = null
      return
    }
    if (i === 0 && line.startsWith('#!')) return
    if (/^\s*#/.test(line)) {
      out.add(i)
      return
    }
    if (ext === '.py') {
      for (const q of ['"""', "'''"]) if (line.split(q).length % 2 === 0) triple = q
    } else {
      const m = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line)
      if (m) heredoc = m[2]
      else stack = shellContexts(line, stack, esc)
    }
  })
  return out
}

function countHashLines(text, ext) {
  const lines = text.split('\n')
  let total = 0
  let block = null
  const flush = () => {
    if (block) total += untaggedInBlock(block.join('\n'), block.length)
    block = null
  }
  const comments = hashCommentLines(text, ext)
  lines.forEach((line, i) => {
    if (comments.has(i)) (block ??= []).push(line.trim())
    else flush()
  })
  flush()
  return total
}

export function vueTemplateComments(node, out = []) {
  if (node.type === 3) out.push(node.loc.source)
  for (const child of node.children ?? []) vueTemplateComments(child, out)
  for (const branch of node.branches ?? []) vueTemplateComments(branch, out)
  return out
}

export function scriptKindOf(lang) {
  return lang === 'ts' || lang === 'tsx' ? ts.ScriptKind.TS : ts.ScriptKind.JS
}

function countVue(text) {
  const { descriptor } = parseSfc(text)
  let total = 0
  for (const block of [descriptor.script, descriptor.scriptSetup]) {
    if (block) total += countScript(block.content, scriptKindOf(block.lang))
  }
  if (descriptor.template?.ast) {
    for (const raw of vueTemplateComments(descriptor.template.ast)) total += untaggedInBlock(raw, raw.split('\n').length)
  }
  for (const st of descriptor.styles) total += countLexed(st.content, 'css')
  return total
}

export function scriptKind(ext) {
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.jsx') return ts.ScriptKind.JSX
  return ['.ts', '.mts', '.cts'].includes(ext) ? ts.ScriptKind.TS : ts.ScriptKind.JS
}

export function countUntaggedComments(file, text) {
  if (commentScanExempt(file)) return 0
  const ext = extname(file)
  if (SCRIPT_EXT.has(ext)) return countScript(text, scriptKind(ext))
  if (ext === '.vue') return countVue(text)
  if (ext === '.sql') return countLexed(text, 'sql')
  if (ext === '.css') return countLexed(text, 'css')
  if (LINE_EXT.has(ext)) return countHashLines(text, ext)
  return 0
}
