#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { classify, currentBranch, mayRunGit, pushConfigRedirects, simpleCommands, unmodelledForm } from './check-no-upstream-backlinks.mjs'

export const CODE_PATHS = [
  'app',
  'server',
  'shared',
  'lib',
  'plugin',
  'copilot-plugin',
  'codex-plugin',
  'drizzle',
  'scripts',
  'tools',
  'infra',
  '.github/workflows',
  '.claude-plugin',
  '.claude/settings.json',
  'package.json',
  'package-lock.json',
  'nuxt.config.ts',
  'tsconfig.json',
  'eslint.config.mjs',
  'vitest.config.ts',
  'Dockerfile',
]

// why(invariant): the owner may tune RISK_PATHS; a push touching none needs no recorded review, GitHub's Copilot PR review covers every push
export const RISK_PATHS = [
  'server/usage/',
  'server/reconciliation/',
  'server/attribution/',
  'server/ai-budget/',
  'server/utils/tag-session',
  'server/mcp/reclassify',
  'server/mcp/flows',
  'server/mcp/forms',
  'server/workers/',
  'drizzle/migrations/',
  'server/auth/',
  'server/db/rls',
  'server/db/request-rls',
  'server/db/machine-rls',
  'server/middleware/',
  'shared/auth/',
  'infra/',
  '.github/workflows/',
  'tools/publish/',
  'scripts/build.sh',
]

export const REVIEW_PROMPT = 'scripts/external-review-prompt.md'

export function isRiskPath(file) {
  return RISK_PATHS.some((p) => String(file).startsWith(p))
}

export function isPush(command) {
  return pushCommands(command).length > 0 || (mayRunGit(command) && unmodelledForm(command) !== null)
}

function pushCommands(command) {
  return simpleCommands(command).filter((w) => {
    const c = classify(w)
    return c?.tool === 'git' && c.sub === 'push'
  })
}

export function pushSkipsReview(command) {
  const pushes = pushCommands(command)
  return (
    pushes.length > 0 &&
    pushes.every((words) => {
      const prefix = []
      for (const w of words) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) break
        prefix.push(w)
      }
      return prefix.includes('SKIP_EXTERNAL_REVIEW=1')
    })
  )
}
const MIN_REVIEW_BYTES = 200

const gitDefault = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

export function codeFingerprint(ref, git = gitDefault) {
  const trees = CODE_PATHS.map((p) => {
    try {
      return `${p}:${git(['rev-parse', `${ref}:${p}`])}`
    } catch {
      return `${p}:-`
    }
  })
  return createHash('sha256').update(trees.join('\n')).digest('hex')
}

function ledgerPath(git = gitDefault) {
  return join(resolve(git(['rev-parse', '--git-common-dir'])), 'tokenscope-reviewed-code')
}

export function reviewedFingerprints(text) {
  return new Set(
    String(text ?? '')
      .split('\n')
      .map((l) => l.split('\t')[0].trim())
      .filter(Boolean),
  )
}

export function parseLedger(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) => l.split('\t').map((c) => c.trim()))
    .filter((c) => c[0])
    .map(([fp, sha, at, file, credits, tokens, findings]) => ({
      fp,
      sha: sha || null,
      at: at || null,
      file: file || null,
      credits: credits && credits !== '-' ? Number(credits) : null,
      tokens: tokens && tokens !== '-' ? tokens : null,
      findings: findings && findings !== '-' ? Number(findings) : null,
    }))
}

const scale = (n) => {
  const m = /^([\d.,]+)([kKmM]?)$/.exec(n)
  return m ? Number(m[1].replace(/,/g, '')) * { '': 1, k: 1e3, m: 1e6 }[m[2].toLowerCase()] : null
}

export function parseReviewOutput(text) {
  const t = String(text ?? '')
  const credits = /^\s*AI Credits\s+([\d.,]+)/m.exec(t)
  const tokens = /^\s*Tokens\s+↑\s*([\d.,]+[kKmM]?)[^\n]*?↓\s*([\d.,]+[kKmM]?)/m.exec(t)
  return {
    credits: credits ? Number(credits[1].replace(/,/g, '')) : null,
    tokens: tokens ? `↑${tokens[1]} ↓${tokens[2]}` : null,
    findings: (t.match(/^\d+\. \*\*/gm) ?? []).length,
  }
}

export function ledgerLine({ fp, sha, at, file }, parsed) {
  return `${fp}\t${sha}\t${at}\t${file}\t${parsed.credits ?? '-'}\t${parsed.tokens ?? '-'}\t${parsed.findings ?? '-'}\n`
}

export function formatReport(entries) {
  const out = []
  let credits = 0
  let up = 0
  let down = 0
  let findings = 0
  for (const e of entries) {
    out.push(
      `${(e.at ?? '?').slice(0, 10)}  credits ${e.credits ?? '-'}  tokens ${e.tokens ?? '-'}  findings ${e.findings ?? '-'}  ${(e.sha ?? '').slice(0, 10)}`,
    )
    credits += e.credits ?? 0
    findings += e.findings ?? 0
    const m = /^↑(\S+) ↓(\S+)$/.exec(e.tokens ?? '')
    if (m) {
      up += scale(m[1]) ?? 0
      down += scale(m[2]) ?? 0
    }
  }
  out.push(`total: ${entries.length} reviews, credits ${Math.round(credits * 100) / 100}, tokens ↑${Math.round(up)} ↓${Math.round(down)}, findings ${findings}`)
  return out.join('\n')
}

export function earlierReviewCovers(shas, newRisk, git = gitDefault) {
  if (!Array.isArray(newRisk)) return false
  const risky = new Set(newRisk)
  for (const sha of shas) {
    try {
      git(['merge-base', '--is-ancestor', sha, 'HEAD'])
      const since = git(['diff', '--name-only', '-z', '--no-renames', '--no-relative', sha, 'HEAD']).split('\0').filter(Boolean)
      if (!since.some((f) => risky.has(f))) return true
    } catch {
      continue
    }
  }
  return false
}

export function newCodeFiles(base, git = gitDefault) {
  try {
    const pathspecs = CODE_PATHS.map((p) => `:(top)${p}`)
    const changed = (from, to) =>
      new Set(
        git(['diff', '--name-only', '-z', '--no-renames', '--no-relative', from, to, '--', ...pathspecs])
          .split('\0')
          .filter(Boolean),
      )
    const vsBase = changed(base, 'HEAD')
    if (base === 'origin/main') {
      const leftMain = git(['merge-base', base, 'HEAD'])
      if (!leftMain) return null
      const own = changed(leftMain, 'HEAD')
      return [...vsBase].filter((f) => own.has(f))
    }
    const forkPoint = git(['merge-base', base, 'origin/main'])
    if (!forkPoint) return null
    const mainChanged = changed(forkPoint, 'origin/main')
    const vsMain = changed('origin/main', 'HEAD')
    return [...vsBase].filter((f) => vsMain.has(f) || !mainChanged.has(f))
  } catch {
    return null
  }
}

function pushBase(git = gitDefault) {
  try {
    return git(['rev-parse', '--abbrev-ref', '@{upstream}'])
  } catch {
    return 'origin/main'
  }
}

export function decide({ command, head, base, reviewed, branch = null, pushRedirected = false, newCode = null, newRisk = null, coveredEarlier = false }) {
  if (!isPush(command)) return { allow: true, reason: 'not a push' }
  if (pushSkipsReview(command)) return { allow: true, reason: 'skipped explicitly' }
  const unmodelled = unmodelledForm(command, branch, pushRedirected)
  if (unmodelled) return { allow: false, unmodelled }
  if (head === base) return { allow: true, reason: 'no code change' }
  if (Array.isArray(newCode) && newCode.length === 0) return { allow: true, reason: 'only code already on origin/main' }
  if (Array.isArray(newRisk) && newRisk.length === 0) return { allow: true, reason: 'no risk path touched' }
  if (reviewed.has(head)) return { allow: true, reason: 'reviewed' }
  if (coveredEarlier) return { allow: true, reason: 'reviewed at an earlier head; no risk path touched since' }
  return { allow: false }
}

function judge(command, extra = {}) {
  const base = pushBase()
  const ledger = ledgerPath()
  const newCode = newCodeFiles(base)
  const newRisk = Array.isArray(newCode) ? newCode.filter(isRiskPath) : null
  const text = existsSync(ledger) ? readFileSync(ledger, 'utf8') : ''
  const head = codeFingerprint('HEAD')
  const reviewed = reviewedFingerprints(text)
  // why(perf): each earlier review costs a git process and the hook has 20 s, so the newest are tried first and none when this exact code is reviewed.
  const earlier = () => parseLedger(text).map((e) => e.sha).filter(Boolean).reverse()
  const d = decide({
    command,
    head,
    base: codeFingerprint(base),
    reviewed,
    newCode,
    newRisk,
    coveredEarlier: newRisk?.length && !reviewed.has(head) ? earlierReviewCovers(earlier(), newRisk) : false,
    ...extra,
  })
  return { d, base, newCode, newRisk }
}

function listed(files) {
  return files.length > 5 ? `${files.slice(0, 5).join(', ')} and ${files.length - 5} more` : files.join(', ')
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }),
  )
}

function main(argv) {
  if (argv[0] === '--hook') {
    let command
    try {
      command = String(JSON.parse(readFileSync(0, 'utf8'))?.tool_input?.command ?? '')
    } catch {
      return 0
    }
    if (!isPush(command)) return 0
    try {
      const { d, base, newRisk } = judge(command, {
        branch: currentBranch(gitDefault),
        pushRedirected: pushConfigRedirects(gitDefault),
      })
      if (d.unmodelled) {
        deny(`External-review gate: cannot check this push: ${d.unmodelled}.`)
      } else if (!d.allow) {
        deny(
          `External-review gate: this push changes a risk path against ${base} and no external review is recorded for it` +
            (newRisk?.length ? ` (${listed(newRisk)}). ` : '. ') +
            `Run ONE external review at the ready head of the PR with the template ${REVIEW_PROMPT} (review the whole PR: \`git diff origin/main...HEAD\`; ` +
            'copilot or another non-Claude executor), do ONE fix pass, then `node scripts/check-external-review.mjs --record <review-output-file>` and push again. ' +
            `Risk paths: ${RISK_PATHS.join(', ')}. Emergency only: prefix the push with SKIP_EXTERNAL_REVIEW=1.`,
        )
      }
    } catch {
      /* no git / no base: fail open, CI and the PR reviewer still run */
    }
    return 0
  }
  if (argv[0] === '--record') {
    const file = argv[1]
    if (!file || !existsSync(file) || statSync(file).size < MIN_REVIEW_BYTES) {
      console.error(`--record needs the external review's output file (at least ${MIN_REVIEW_BYTES} bytes)`)
      return 2
    }
    const fp = codeFingerprint('HEAD')
    const parsed = parseReviewOutput(readFileSync(file, 'utf8'))
    appendFileSync(
      ledgerPath(),
      ledgerLine({ fp, sha: gitDefault(['rev-parse', 'HEAD']), at: new Date().toISOString(), file: resolve(file) }, parsed),
    )
    console.log(
      `recorded: code state ${fp.slice(0, 12)} reviewed (${file}); credits ${parsed.credits ?? '-'}, tokens ${parsed.tokens ?? '-'}, findings ${parsed.findings}`,
    )
    return 0
  }
  if (argv[0] === '--report') {
    const ledger = ledgerPath()
    console.log(formatReport(parseLedger(existsSync(ledger) ? readFileSync(ledger, 'utf8') : '')))
    return 0
  }
  if (argv[0] === '--status') {
    const { d, base, newCode, newRisk } = judge('git push', {
      branch: currentBranch(gitDefault),
      pushRedirected: pushConfigRedirects(gitDefault),
    })
    console.log(
      d.unmodelled
        ? `push refused whatever the review: ${d.unmodelled}`
        : d.allow
          ? `push allowed (${d.reason}, against ${base})`
          : `push needs an external review (risk path changed against ${base}${newRisk?.length ? `: ${listed(newRisk)}` : newCode ? '' : ' (change set unknown)'})`,
    )
    return 0
  }
  console.error('usage: --hook | --record <review-output-file> | --report | --status')
  return 2
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2))
