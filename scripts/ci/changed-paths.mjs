#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { appendFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_PATHS = [
  /^plugin\//,
  /^copilot-plugin\//,
  /^codex-plugin\//,
  /^\.claude-plugin\//,
  /^tests\/unit\/plugin\//,
  /^tests\/helpers\//,
  /^tests\/unit\/helpers\//,
  /^scripts\//,
  /^docs\/skills\//,
  /^server\/azure\//,
  /^server\/usage\/codex-thread-interval\.ts$/,
  /^tools\/fake-azure-monitor\//,
  /^server\/utils\/(resilient-fetch|read-capped|redact-probe-error|mcp|skill-prompts\.gen)\.ts$/,
  /^shared\/(identity\/email|schemas\/display-text|observability\/probe-error-reason|projects\/repo-fingerprint)\.ts$/,
  /^shared\/usage\/(openai-surface|lanes)\.ts$/,
  /^package(-lock)?\.json$/,
  /^tsconfig(\.[\w-]+)?\.json$/,
  /^vitest\.config\.ts$/,
  /^\.gitattributes$/,
  /^\.github\/workflows\/ci\.yml$/,
]

// why(perf): the volume gate takes a quarter of an hour, so a pull request runs it only for schema, migration and index changes, for the reads behind every spend page, Home and My usage (a slower read there once reached main unseen), and for the gate itself; main runs it nightly when NIGHTLY_GATE_PATHS changed (volume-gate-nightly.yml) and before each release.
export const VOLUME_PATHS = [
  /^drizzle\//,
  /^server\/usage\/spend\//,
  /^server\/usage\/(rollup-gate|me-usage-spend|allowance-ask)\.ts$/,
  /^server\/utils\/me-queries\.ts$/,
  /^tests\/volume\//,
  /^tests\/integration\/volume\//,
  /^tests\/integration\/helpers\/volume\.ts$/,
  /^scripts\/ci\/changed-paths\.mjs$/,
  /^\.github\/workflows\/volume-gate(-nightly)?\.yml$/,
]

export const NIGHTLY_GATE_PATHS = [
  ...VOLUME_PATHS,
  /^server\//,
  /^app\//,
  /^shared\//,
  /^tests\/integration\/helpers\//,
  /^vitest\.config\.ts$/,
  /^package(-lock)?\.json$/,
]

export function nightlyGateDue(files) {
  return files == null || files.some((f) => NIGHTLY_GATE_PATHS.some((r) => r.test(f)))
}

// why(invariant): only prose and the design record count as docs; any other file under docs (the frozen prototype, wire captures) and Markdown the product or agents read at run time are code, as a false skip is the costly mistake.
const isDoc = (f) =>
  (/\.md$/.test(f) && !/^(plugin|copilot-plugin|codex-plugin|\.claude-plugin|\.claude|\.github|server|shared|app|tools|scripts|tests|docs\/skills)\//.test(f)) ||
  /^docs\/(design\/canvas|design\/ideas|wiki\/images|assets|archive)\//.test(f)

const LOCAL_STACK_DOCS = [/^docs\/RUN-LOCALLY\.md$/]

export function classify(files) {
  if (files == null) return { plugin: true, code: true, localStack: true, volume: true }
  const docsOnly = files.length > 0 && files.every(isDoc)
  return {
    plugin: files.some((f) => PLUGIN_PATHS.some((r) => r.test(f))),
    code: !docsOnly,
    localStack: !docsOnly || files.some((f) => LOCAL_STACK_DOCS.some((r) => r.test(f))),
    volume: files.some((f) => VOLUME_PATHS.some((r) => r.test(f))),
  }
}

export function changedFiles(base, head, cwd = process.cwd()) {
  if (!base || /^0+$/.test(base)) return null
  try {
    // why(invariant): without rename detection a moved file lists its old path too, so code moved into docs still counts as code, and -z keeps non-ASCII paths unquoted.
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, head], { encoding: 'utf8', cwd })
    return out.split('\0').filter(Boolean)
  } catch {
    // absent-ok: a base the clone does not hold means every job runs, the safe default.
    return null
  }
}

const isMain = () => {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1] ?? ''))
  } catch {
    // absent-ok: no script path means this module was imported, not run
    return false
  }
}

if (isMain()) {
  const [base, head] = process.argv.slice(2)
  const files = changedFiles(base, head ?? 'HEAD')
  const c = classify(files)
  const lines = [`plugin=${c.plugin}`, `code=${c.code}`, `local_stack=${c.localStack}`, `volume=${c.volume}`]
  console.log(files == null ? 'changed paths: unknown base, running every job' : `changed paths: ${files.length} files`)
  console.log(lines.join('\n'))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}
