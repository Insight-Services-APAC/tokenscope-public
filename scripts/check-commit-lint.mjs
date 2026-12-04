#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { currentBranch, gitOrGh, mayRunGit, pushConfigRedirects, simpleCommands, unmodelledForm } from './check-no-upstream-backlinks.mjs'

const LINTABLE = /\.(m?js|cjs|ts|mts|vue)$/

export function commitShape(command) {
  let commit = false
  let stages = false
  for (const words of simpleCommands(command)) {
    const c = gitOrGh(words)
    if (c?.tool !== 'git') continue
    if (c.sub === 'add') stages = true
    if (c.sub === 'commit') {
      commit = true
      if (c.args.some((a) => a === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a))) stages = true
    }
  }
  return { commit, stages }
}

export function isCommit(command) {
  return commitShape(command).commit
}

export function lintDecision(command, { branch = null, pushRedirected = false, aliasOf } = {}) {
  const shape = commitShape(command)
  if (shape.commit || mayRunGit(command)) {
    const why = unmodelledForm(command, branch, pushRedirected, aliasOf)
    if (why) return { refused: why }
  }
  return shape.commit ? { lint: true, stages: shape.stages } : null
}

export function changedFiles(stages, git = (args) => execFileSync('git', args, { encoding: 'utf8' })) {
  const names = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR']).split('\n')
  if (stages) {
    names.push(...git(['diff', '--name-only', '--diff-filter=ACMR']).split('\n'))
    names.push(...git(['ls-files', '--others', '--exclude-standard']).split('\n'))
  }
  return [...new Set(names.map((n) => n.trim()).filter((n) => LINTABLE.test(n) && existsSync(n)))]
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }),
  )
}

export function eslintEntry() {
  return join('node_modules', 'eslint', 'bin', 'eslint.js')
}

function main() {
  let command
  try {
    command = String(JSON.parse(readFileSync(0, 'utf8'))?.tool_input?.command ?? '')
  } catch {
    return
  }
  const shape = lintDecision(command, { branch: currentBranch(), pushRedirected: pushConfigRedirects() })
  if (shape?.refused) {
    deny(`Lint gate: cannot check this commit: ${shape.refused}.`)
    return
  }
  if (!shape) return
  const eslint = eslintEntry()
  if (!existsSync(eslint)) return
  let files
  try {
    files = changedFiles(shape.stages)
  } catch {
    return
  }
  if (!files.length) return
  const r = spawnSync(process.execPath, [eslint, '--no-warn-ignored', ...files], { encoding: 'utf8', timeout: 50_000 })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-25).join('\n')
  if (r.status === 1) deny(`Lint gate: eslint reports errors in files this commit can include. Fix them, then commit.\n${out}`)
  else if (r.status !== 0) {
    deny(`Lint gate: eslint did not finish (${r.error?.message ?? (r.signal ? `signal ${r.signal}` : `exit ${r.status}`)}), so nothing was linted. Fix that, then commit.\n${out}`)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
