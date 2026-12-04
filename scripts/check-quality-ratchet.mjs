#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareRule, readBaseBaseline, readBaseText, readBaseline, writeBaseline, BASELINE_FILE } from './lib/ratchet.mjs'
import { scan } from './lib/quality-scan.mjs'
import { trustCounts } from './lib/trust-scan.mjs'

const ROOT = process.cwd()

const RULES = {
  markers: {
    count: (f) => f.markers,
    what: 'untracked task markers (the upper-case to-do, fix-me, hack and triple-x tags, or the word work-around spelt as one word, not followed by its issue number, e.g. <TAG>(#123))',
    fix: 'Do the work in this PR. If it must wait, open an issue and name it on the same line after the marker, e.g. <TAG>(#123): a marker with no issue is a task nobody tracks.',
  },
  suppressions: {
    count: (f) => f.suppressions,
    what: 'untracked lint and type-check suppressions (ESLint disable comments and the @ts- ignore, expect-error and nocheck directives, with no issue number straight after the directive or, for ESLint, at the start of its description)',
    fix: 'Fix the lint or type error instead of silencing it. If the rule is wrong for the code base, change it in eslint.config.mjs or tsconfig through review. If it must stay for now, open an issue and name it on the line: an ESLint directive in its description (`<rule> -- #123 <why>`), a TypeScript directive after it (`#123 <why>`).',
  },
  comments: {
    count: (f) => f.untaggedComments,
    what: 'untagged comment lines (every comment except the tagged why, a tracked marker and a directive a tool reads; SQL comments in sql templates, CSS, shell and Python comments and Vue template comments count too)',
    fix: 'Move what the comment knows to where it stays true: a test name, a type, a named constant or function, or docs/. What code cannot say gets one tagged line: // why(<tag>): <one line>, tag security, rls, rbac, provider, perf or invariant (only when no test pins the rule), at most 3 lines, no dates, issue or PR numbers, incident stories or "used to". Then delete the comment.',
  },
  'gate-test-negative-control': {
    count: (f) => f.gate?.negativeControl ?? 0,
    what: 'a source-text gate test (it lists files and reads them) with no test titled "... (negative control)"',
    fix: 'Add a test titled "<what it flags> (negative control)" that runs the scanner on an inline bad fixture and expects it flagged; without one the gate can pass while matching nothing.',
  },
  'gate-test-scan-live': {
    count: (f) => f.gate?.scanLive ?? 0,
    what: 'a source-text gate test with no test titled "... (the scan is live)"',
    fix: 'Add a test titled "<what it finds> (the scan is live)" asserting a lower bound on the files or sites the scan found; without one a moved folder makes the gate scan nothing and pass.',
  },
  'plugin-trust': {
    countAll: (root) => trustCounts(root),
    what: 'reads of HOME, USERPROFILE or SystemRoot from the environment, or os.homedir() / os.userInfo(), in plugin scripts, with no trust-ok note (a checked-out repository can set these for the session)',
    fix: 'Use realHome() from real-home.mjs, or windowsPowerShellPath() / windowsSystem32Path() from emit-helper-spawn.mjs. If the value may follow the repository, say why on the line or the line above: // trust-ok: <why>.',
  },
}

const ESLINT_SUPPRESSIONS = 'eslint-suppressions.json'

function currentCounts(files) {
  const out = {}
  for (const [rule, def] of Object.entries(RULES)) {
    out[rule] = {}
    for (const f of files) out[rule][f.file] = def.count ? def.count(f) : 0
    if (def.countAll) Object.assign(out[rule], def.countAll(ROOT))
  }
  return out
}

function suppressionCounts(text) {
  const out = {}
  for (const [file, rules] of Object.entries(JSON.parse(text))) {
    for (const [rule, { count }] of Object.entries(rules)) {
      if (!Number.isInteger(count) || count < 0) throw new Error(`${ESLINT_SUPPRESSIONS}: "${file}" -> "${rule}" count is ${JSON.stringify(count)}`)
      ;(out[`eslint:${rule}`] ??= {})[file] = count
    }
  }
  return out
}

function checkEslintSuppressions(baseRef) {
  const path = join(ROOT, ESLINT_SUPPRESSIONS)
  const head = existsSync(path) ? suppressionCounts(readFileSync(path, 'utf8')) : {}
  let base
  try {
    base = suppressionCounts(readBaseText(ROOT, ESLINT_SUPPRESSIONS, baseRef))
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(ESLINT_SUPPRESSIONS)) throw e
    return []
  }
  const raised = []
  for (const rule of new Set([...Object.keys(head), ...Object.keys(base)])) {
    const now = head[rule] ?? {}
    const r = compareRule(base[rule] ?? {}, now, (file) => !(file in now) && !existsSync(join(ROOT, file)))
    raised.push(...r.grown.map((g) => ({ rule, ...g })))
  }
  return raised
}

function main() {
  const update = process.argv.includes('--update')
  const current = currentCounts(scan(ROOT))

  if (process.argv.includes('--init')) {
    const baseline = readBaseline(ROOT)
    const added = Object.keys(RULES).filter((r) => !(r in baseline))
    for (const r of added) baseline[r] = current[r]
    writeBaseline(ROOT, baseline)
    console.log(`Quality ratchet: ${BASELINE_FILE} written; new rule(s): ${added.join(', ') || 'none'}.`)
    return
  }

  const baseline = readBaseline(ROOT)
  const missing = Object.keys(RULES).filter((r) => !(r in baseline))
  if (missing.length) {
    console.error(`Quality ratchet: ${BASELINE_FILE} has no counts for: ${missing.join(', ')}.`)
    console.error('Run `node scripts/check-quality-ratchet.mjs --init` once, in the PR that adds the rule, and commit the file.')
    process.exit(1)
  }

  const base = readBaseBaseline(ROOT)
  if (base.baseline) {
    const raised = []
    for (const rule of Object.keys(RULES)) {
      if (!(rule in base.baseline)) continue
      const was = base.baseline[rule]
      const head = baseline[rule]
      const counts = { ...head }
      for (const file of Object.keys(was)) {
        if (!(file in counts) && existsSync(join(ROOT, file))) counts[file] = 0
      }
      const r = compareRule(was, counts, (file) => !(file in head) && !existsSync(join(ROOT, file)))
      raised.push(...r.grown.map((g) => ({ rule, ...g })))
    }
    if (raised.length) {
      console.error(`Quality ratchet: ${BASELINE_FILE} raises ${raised.length} ceiling(s) set on ${base.ref}.\n`)
      for (const g of raised) console.error(`  ${g.rule}: ${g.file}  ${g.was} -> ${g.now}`)
      console.error(`\nA ceiling only comes down. Restore ${BASELINE_FILE} from ${base.ref}, fix the new violations, then run --update.`)
      process.exit(1)
    }
  } else if (!update) {
    console.log(`Quality ratchet: no ${BASELINE_FILE} on ${base.ref}; checking the tree against this branch's file only.`)
  }

  const eslintRaised = checkEslintSuppressions(base.ref)
  if (eslintRaised.length) {
    console.error(`Quality ratchet: ${ESLINT_SUPPRESSIONS} raises ${eslintRaised.length} ceiling(s) set on ${base.ref}.\n`)
    for (const g of eslintRaised) console.error(`  ${g.rule}: ${g.file}  ${g.was} -> ${g.now}`)
    console.error(`\nFix the new lint errors instead of suppressing them. Restore ${ESLINT_SUPPRESSIONS} from ${base.ref}; to lower it, run \`npx eslint . --prune-suppressions\`.`)
    process.exit(1)
  }

  const grown = []
  const shrunk = []
  const moved = []
  for (const rule of Object.keys(RULES)) {
    const r = compareRule(baseline[rule] ?? {}, current[rule], (file) => !(file in current[rule]))
    grown.push(...r.grown.map((g) => ({ rule, ...g })))
    shrunk.push(...r.shrunk.map((s) => ({ rule, ...s })))
    moved.push(...r.moved.map((m) => ({ rule, ...m })))
  }

  if (grown.length) {
    console.error(`Quality ratchet: ${grown.length} count(s) grew. Counts may go down, never up.\n`)
    for (const g of grown) {
      console.error(`  ${g.rule}: ${g.file}  ${g.was} -> ${g.now}`)
      console.error(`    ${RULES[g.rule].what}`)
      console.error(`    Instead: ${RULES[g.rule].fix}\n`)
    }
    if (update) console.error(`Not updating ${BASELINE_FILE}: --update only lowers counts.`)
    process.exit(1)
  }

  if (update) {
    writeBaseline(ROOT, current)
    console.log(`Quality ratchet: ${BASELINE_FILE} written (${shrunk.length} count(s) lowered, ${moved.length} moved to a new path).`)
    return
  }

  if (shrunk.length || moved.length) {
    console.error(`Quality ratchet: ${shrunk.length} count(s) went down, ${moved.length} moved with a renamed or new file. Write the baseline back.\n`)
    for (const s of shrunk) console.error(`  ${s.rule}: ${s.file}  ${s.was} -> ${s.now}`)
    for (const m of moved) console.error(`  ${m.rule}: ${m.file}  new path, ${m.now} (within what the files no longer present held)`)
    console.error(`\nRun \`node scripts/check-quality-ratchet.mjs --update\` and commit ${BASELINE_FILE} in this PR.`)
    process.exit(1)
  }

  console.log('Quality ratchet: no count changed.')
}

try {
  main()
} catch (e) {
  console.error(`Quality ratchet: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}
