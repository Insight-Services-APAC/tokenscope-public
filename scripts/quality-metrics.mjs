#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gateTestFiles, scan, SOURCE_ROOTS, TEST_ROOTS } from './lib/quality-scan.mjs'

const ROOT = process.cwd()
const args = new Set(process.argv.slice(2))
const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : 0)

function deterministicChecks() {
  const rulesDir = join(ROOT, 'eslint-rules')
  const customEslintRules = existsSync(rulesDir)
    ? readdirSync(rulesDir).filter((f) => /\.(m?js|ts)$/.test(f) && !f.startsWith('index.')).length
    : 0

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const wfDir = join(ROOT, '.github/workflows')
  const workflows = existsSync(wfDir)
    ? readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(join(wfDir, f), 'utf8')).join('\n')
    : ''
  const reached = new Set([workflows])
  const seen = new Set()
  const queue = [...workflows.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1])
  while (queue.length) {
    const name = queue.shift()
    if (seen.has(name) || !pkg.scripts?.[name]) continue
    seen.add(name)
    reached.add(pkg.scripts[name])
    for (const m of pkg.scripts[name].matchAll(/npm run ([\w:-]+)/g)) queue.push(m[1])
  }
  const reachedText = [...reached].join('\n')
  const checkScripts = readdirSync(join(ROOT, 'scripts')).filter((f) => /^check-.*\.mjs$/.test(f))
  const ciCheckScripts = checkScripts.filter((f) => reachedText.includes(`scripts/${f}`)).sort()

  const gateTests = gateTestFiles(ROOT)

  return {
    customEslintRules,
    ciCheckScripts: ciCheckScripts.length,
    ciCheckScriptNames: ciCheckScripts,
    checkScriptsNotInCi: checkScripts.filter((f) => !ciCheckScripts.includes(f)).sort(),
    sourceTextGateTests: gateTests.length,
    total: customEslintRules + ciCheckScripts.length + gateTests.length,
  }
}

function codeShape(files) {
  const byRoot = {}
  for (const r of [...SOURCE_ROOTS, ...TEST_ROOTS]) byRoot[r] = { files: 0, lines: 0, comments: 0, markers: 0, suppressions: 0, trackedMarkers: 0, trackedSuppressions: 0 }
  for (const f of files) {
    const b = byRoot[f.root]
    if (!b) continue
    b.files++
    b.lines += f.lines
    b.comments += f.comments
    b.markers += f.markers
    b.suppressions += f.suppressions
    b.trackedMarkers += f.trackedMarkers
    b.trackedSuppressions += f.trackedSuppressions
  }
  const sum = (roots) => roots.reduce(
    (a, r) => ({
      files: a.files + byRoot[r].files,
      lines: a.lines + byRoot[r].lines,
      comments: a.comments + byRoot[r].comments,
      markers: a.markers + byRoot[r].markers,
      suppressions: a.suppressions + byRoot[r].suppressions,
      trackedMarkers: a.trackedMarkers + byRoot[r].trackedMarkers,
      trackedSuppressions: a.trackedSuppressions + byRoot[r].trackedSuppressions,
    }),
    { files: 0, lines: 0, comments: 0, markers: 0, suppressions: 0, trackedMarkers: 0, trackedSuppressions: 0 },
  )
  const withShare = (o) => ({ ...o, commentShare: pct(o.comments, o.lines) })
  return {
    roots: Object.fromEntries(Object.entries(byRoot).map(([k, v]) => [k, withShare(v)])),
    source: withShare(sum(SOURCE_ROOTS)),
    tests: withShare(sum(TEST_ROOTS)),
  }
}

function instructionLines() {
  const count = (f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8').split('\n').length - 1 : 0)
  const agents = count('AGENTS.md')
  const claude = count('CLAUDE.md')
  return { agentsMd: agents, claudeMd: claude, total: agents + claude }
}

const FIX_REF = /\b(?:fix(?:es|ed|ing)?|follow-?up|revert(?:s|ed|ing)?|regression)\b[^.\n]{0,60}?(?:#|\bPR\s+|\bpull request\s+|\bissue\s+)(\d+)\b/gi
const fixRefs = (text) => new Set([...text.matchAll(FIX_REF)].map((m) => Number(m[1])))

function fixupRate() {
  if (args.has('--no-gh')) return { skipped: 'turned off with --no-gh' }
  let prs
  try {
    const out = execFileSync(
      'gh',
      ['pr', 'list', '--state', 'merged', '--limit', '200', '--json', 'number,title,body,mergedAt,closingIssuesReferences'],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 },
    )
    prs = JSON.parse(out)
  } catch (e) {
    const why = e.code === 'ENOENT' ? 'the GitHub CLI (gh) is not installed' : `gh failed: ${String(e.stderr || e.message).trim().split('\n')[0]}`
    return { skipped: why }
  }
  const WEEK = 7 * 24 * 3600 * 1000
  const fixed = []
  const settled = prs.filter((p) => Date.now() - Date.parse(p.mergedAt) >= WEEK)
  for (const p of settled) {
    const pAt = Date.parse(p.mergedAt)
    const closes = new Set((p.closingIssuesReferences ?? []).map((i) => i.number))
    const by = prs.find((q) => {
      const qAt = Date.parse(q.mergedAt)
      if (q.number === p.number || qAt <= pAt || qAt - pAt > WEEK) return false
      const refs = fixRefs(`${q.title}\n${q.body ?? ''}`)
      return refs.has(p.number) || [...closes].some((n) => refs.has(n))
    })
    if (by) fixed.push({ pr: p.number, fixedBy: by.number })
  }
  return { mergedPrs: settled.length, newerLeftOut: prs.length - settled.length, fixedWithin7Days: fixed.length, rate: pct(fixed.length, settled.length), pairs: fixed }
}

const files = scan(ROOT)
const report = {
  at: new Date().toISOString(),
  commit: (() => {
    try {
      return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      // absent-ok: outside a git checkout the report has no commit; every count below still stands.
      return null
    }
  })(),
  deterministicChecks: deterministicChecks(),
  code: codeShape(files),
  instructionLines: instructionLines(),
  fixupRate: fixupRate(),
}

if (!args.has('--json')) {
  const c = report.code
  const d = report.deterministicChecks
  const f = report.fixupRate
  const rows = [
    ['commit', report.commit ?? '-'],
    ['deterministic checks', `${d.total} (ESLint rules ${d.customEslintRules}, CI check scripts ${d.ciCheckScripts}, source-text gate tests ${d.sourceTextGateTests})`],
    ['source files / lines', `${c.source.files} / ${c.source.lines}`],
    ['comment share, source', `${c.source.commentShare}%  (${SOURCE_ROOTS.map((r) => `${r} ${c.roots[r].commentShare}%`).join(', ')})`],
    ['comment share, tests', `${c.tests.commentShare}%  (${c.tests.files} files, ${c.tests.lines} lines)`],
    ['markers, untracked', `${c.source.markers + c.tests.markers} (source ${c.source.markers}, tests ${c.tests.markers}); tracked ${c.source.trackedMarkers + c.tests.trackedMarkers}`],
    ['suppressions, untracked', `${c.source.suppressions + c.tests.suppressions} (source ${c.source.suppressions}, tests ${c.tests.suppressions}); tracked ${c.source.trackedSuppressions + c.tests.trackedSuppressions}`],
    ['AGENTS.md + CLAUDE.md', `${report.instructionLines.total} lines (${report.instructionLines.agentsMd} + ${report.instructionLines.claudeMd})`],
    ['fix-up rate', f.skipped ? `skipped: ${f.skipped}` : `${f.rate}% (${f.fixedWithin7Days} of ${f.mergedPrs} merged PRs; ${f.newerLeftOut} newer than 7 days left out)`],
  ]
  const w = Math.max(...rows.map((r) => r[0].length))
  for (const [k, v] of rows) console.log(`${k.padEnd(w)}  ${v}`)
  console.log('')
}
console.log(JSON.stringify(report, null, 2))
