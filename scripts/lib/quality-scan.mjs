import { execFileSync } from 'node:child_process'
import { countUntaggedComments } from './comment-scan.mjs'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import ts from 'typescript'

export const SOURCE_ROOTS = ['app', 'server', 'shared', 'lib', 'plugin', 'copilot-plugin', 'scripts', 'drizzle']
export const TEST_ROOTS = ['tests']

const EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.sql', '.sh', '.ps1', '.py', '.css'])
const SKIP_DIRS = new Set(['node_modules', '.nuxt', '.output', '.data', '.nitro', '.cache', 'dist', '.git'])

// why(invariant): built from parts so this file does not count its own markers
const MARKER_RE = new RegExp('\\b(?:' + ['TO' + 'DO', 'FIX' + 'ME', 'HA' + 'CK', 'X' + 'XX'].join('|') + ')\\b|\\bwork' + 'around\\b', 'gi')
const MARKER_UPPER = new Set(['TO' + 'DO', 'FIX' + 'ME', 'HA' + 'CK', 'X' + 'XX'])
const SUPPRESSION_RE = new RegExp('eslint-' + 'disable(?:-next-line|-line)?\\b|@ts-' + '(?:ignore|expect-error|nocheck)\\b', 'g')

const toPosix = (p) => p.split(sep).join('/')

function walk(root, dir, out) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(root, full, out)
    else out.push(toPosix(relative(root, full)))
  }
}

export function listFiles(root, roots) {
  let files
  try {
    const out = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard', '--', ...roots], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    })
    files = out.split('\0').filter(Boolean)
  } catch {
    files = []
    for (const r of roots) walk(root, join(root, r), files)
  }
  return files
    .filter((f) => EXTENSIONS.has(extname(f)) && existsSync(join(root, f)) && statSync(join(root, f)).isFile())
    .sort()
}

export function countLines(file, text) {
  const ext = extname(file)
  let lines = 0
  let comments = 0
  let inBlock = false
  let inHtml = false
  const hash = ext === '.sh' || ext === '.ps1' || ext === '.py'
  const lineStarts = ext === '.sql' ? ['--', '//'] : hash ? ['#'] : ext === '.css' ? [] : ['//']
  let inPsBlock = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    lines++
    if (inBlock) {
      comments++
      if (line.includes('*/')) inBlock = false
      continue
    }
    if (inHtml) {
      comments++
      if (line.includes('-->')) inHtml = false
      continue
    }
    if (inPsBlock) {
      comments++
      if (line.includes('#>')) inPsBlock = false
      continue
    }
    if (hash && line.startsWith('#!')) continue
    if (ext === '.ps1' && line.startsWith('<#')) {
      comments++
      inPsBlock = !line.slice(2).includes('#>')
      continue
    }
    if (lineStarts.some((s) => line.startsWith(s))) {
      comments++
    } else if (!hash && line.startsWith('/*')) {
      comments++
      inBlock = !line.slice(2).includes('*/')
    } else if (ext === '.vue' && line.startsWith('<!--')) {
      comments++
      inHtml = !line.slice(4).includes('-->')
    }
  }
  return { lines, comments }
}

const LEADING_ISSUE = /^\s*[(:]?\s*#\d+\b/
const tracked = (text, m, eslint) => {
  const nl = text.indexOf('\n', m.index)
  let rest = text.slice(m.index + m[0].length, nl < 0 ? text.length : nl)
  const ends = ['*/', '-->', '#>'].map((t) => rest.indexOf(t)).filter((i) => i >= 0)
  if (ends.length) rest = rest.slice(0, Math.min(...ends))
  if (!eslint) return LEADING_ISSUE.test(rest)
  const sep = rest.match(/\s-{2,}\s/)
  return sep !== null && /^\s*#\d+\b/.test(rest.slice(sep.index + sep[0].length))
}

function markerMatches(text) {
  return [...text.matchAll(MARKER_RE)].filter((m) => !(MARKER_UPPER.has(m[0].toUpperCase()) && m[0] !== m[0].toUpperCase()))
}

export function countMarkers(text) {
  return markerMatches(text).filter((m) => !tracked(text, m, false)).length
}

export function countTrackedMarkers(text) {
  return markerMatches(text).filter((m) => tracked(text, m, false)).length
}

const isEslint = (m) => m[0].startsWith('eslint')

const isTypeTest = (file) => file != null && file.endsWith('.test-d.ts')
const isExpectError = (m) => m[0] === '@ts-' + 'expect-error'
const suppressionMatches = (text, file) =>
  [...text.matchAll(SUPPRESSION_RE)].filter((m) => !(isTypeTest(file) && isExpectError(m)))

export function countSuppressions(text, file) {
  return suppressionMatches(text, file).filter((m) => !tracked(text, m, isEslint(m))).length
}

export function countTrackedSuppressions(text, file) {
  return suppressionMatches(text, file).filter((m) => tracked(text, m, isEslint(m))).length
}

export function scan(root) {
  const out = []
  for (const file of listFiles(root, [...SOURCE_ROOTS, ...TEST_ROOTS])) {
    const text = readFileSync(join(root, file), 'utf8')
    const top = file.split('/')[0]
    out.push({
      file,
      root: top,
      isTest: TEST_ROOTS.includes(top),
      ...countLines(file, text),
      markers: countMarkers(text),
      suppressions: countSuppressions(text, file),
      untaggedComments: countUntaggedComments(file, text),
      trackedMarkers: countTrackedMarkers(text),
      trackedSuppressions: countTrackedSuppressions(text, file),
      gate: /^tests\/unit\/.*\.test\.ts$/.test(file) && isGateTest(text) ? gateTestGaps(text) : null,
    })
  }
  return out
}

export function isGateTest(text) {
  return /\breadFile(?:Sync)?\s*\(/.test(text) && /\breaddir(?:Sync)?\s*\(|\bglob(?:Sync)?\s*\(|ls-files/.test(text)
}

export function gateTestFiles(root) {
  return listFiles(root, ['tests/unit'])
    .filter((f) => /\.test\.ts$/.test(f))
    .filter((f) => isGateTest(readFileSync(join(root, f), 'utf8')))
}

const TEST_FNS = new Set(['it', 'test'])
const SKIP = new Set(['skip', 'todo', 'fails'])

function testCallee(e) {
  if (ts.isIdentifier(e)) return TEST_FNS.has(e.text) ? 'run' : null
  if (ts.isPropertyAccessExpression(e)) {
    const base = testCallee(e.expression)
    if (!base) return null
    return SKIP.has(e.name.text) ? 'skip' : base
  }
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'each') {
    return testCallee(e.expression.expression)
  }
  return null
}

const isSkippedSuite = (e) =>
  (ts.isIdentifier(e) && /^x(?:it|test|describe)$/.test(e.text)) ||
  (ts.isPropertyAccessExpression(e) && SKIP.has(e.name.text) && ts.isIdentifier(e.expression) && /^(?:describe|suite|it|test)$/.test(e.expression.text))

export function runningTestTitles(text) {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const titles = []
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      if (isSkippedSuite(n.expression)) return
      if (testCallee(n.expression) === 'skip') return
      const arg = n.arguments[0]
      if (testCallee(n.expression) === 'run' && arg) {
        if (ts.isStringLiteralLike(arg)) titles.push(arg.text)
        else if (ts.isTemplateExpression(arg)) titles.push(arg.head.text + arg.templateSpans.map((t) => t.literal.text).join(''))
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return titles
}

export function gateTestGaps(text) {
  const titles = runningTestTitles(text)
  return {
    negativeControl: titles.some((t) => /negative control/i.test(t)) ? 0 : 1,
    scanLive: titles.some((t) => /scan is live/i.test(t)) ? 0 : 1,
  }
}
