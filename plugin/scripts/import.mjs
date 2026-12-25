#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isMainModule } from './is-main.mjs'
import { assertConfinedPath } from './argv-guard.mjs'
import { claudeConfigDir } from './claude-config-dir.mjs'
import { realHome } from './plugin-runtime.mjs'
import { collectRecords, listTranscriptFiles } from './backfill.mjs'
import { resolveRepoProjectCode, computeCodeHash } from './tag-repo.mjs'
import { call, resolveCredential } from './work-client.mjs'
import { rerunWithCleanEnv } from './clean-node.mjs'

// why(invariant): mirrors server/usage/instance-import.ts IMPORT_MAX_RECORDS; plugins cannot import TypeScript.
export const BATCH_RECORDS = 500
const BATCH_TIMEOUT_MS = 120_000
const BATCH_ATTEMPTS = 3
const UNTAGGED = '(untagged)'

const defaultProjectsRoot = () => join(claudeConfigDir({ home: realHome() }), 'projects')

export function parseImportArgs(argv, { projectsRoot = defaultProjectsRoot() } = {}) {
  const out = { dryRun: false, json: false, projectsDir: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--json') out.json = true
    else if (a === '--projects-dir') {
      out.projectsDir = assertConfinedPath(argv[++i] ?? '', { flag: '--projects-dir', roots: [projectsRoot] })
    } else throw new Error(`unknown flag: ${a}`)
  }
  return out
}

// why(provider): list prices per million tokens [input, output, cache read, cache write], only to size a dry run; the server prices the import from its own rate card and its reply is the figure that counts.
const LIST_PRICES = [
  [/opus-5/, [4, 20, 0.2, 5]],
  [/sonnet-5/, [2, 10, 0.1, 2.5]],
  [/haiku-5/, [0.1, 0.5, 0.01, 0.125]],
  [/fable-5/, [8, 40, 0.2, 10]],
  [/opus-4/, [5, 25, 0.5, 6.25]],
  [/sonnet-4/, [3, 15, 0.3, 3.75]],
  [/haiku-4/, [1, 5, 0.1, 1.25]],
]

export function estimateUsd(model, t) {
  const hit = LIST_PRICES.find(([re]) => re.test(String(model)))
  if (!hit) return null
  const [pi, po, pr, pw] = hit[1]
  return (t.input_tokens * pi + t.output_tokens * po + t.cache_read_tokens * pr + t.cache_creation_tokens * pw) / 1e6
}

// why(provider): Claude Code writes one transcript line per content block of a reply, all carrying the reply's request id; a request is one record, with its first time and its largest count per field, so a re-run sends the same record.
export function foldRequests(records) {
  const byRequest = new Map()
  let noId = 0
  for (const r of records) {
    if (!r.requestId || !r.claudeSessionId) {
      noId += 1
      continue
    }
    const key = `${r.claudeSessionId}\0${r.requestId}`
    const seen = byRequest.get(key)
    if (!seen) {
      byRequest.set(key, { ...r, tokens: { ...r.tokens } })
      continue
    }
    if (r.tsMs < seen.tsMs) {
      seen.tsMs = r.tsMs
      seen.ts = r.ts
    }
    for (const f of Object.keys(seen.tokens)) seen.tokens[f] = Math.max(seen.tokens[f], r.tokens[f])
    if (seen.cwd === null) seen.cwd = r.cwd
    if (seen.costUsd === null) seen.costUsd = r.costUsd
  }
  return { requests: [...byRequest.values()].sort((a, b) => a.tsMs - b.tsMs), noId }
}

export function resolveFolderBinding(cwd, { exists = existsSync, resolve = resolveRepoProjectCode } = {}) {
  if (!cwd || !exists(cwd)) return null
  try {
    const r = resolve({ arg: '', cwd })
    return r.source === 'tokenscope' && r.code ? { code: r.code, hash: computeCodeHash(r.code) } : null
  } catch {
    // absent-ok: a folder with no usable .tokenscope is untagged, as live emission leaves it
    return null
  }
}

export function planImport(requests, bindingFor) {
  const folders = new Map()
  const wire = []
  for (const r of requests) {
    const binding = bindingFor(r.cwd)
    const t = r.tokens
    const total = t.input_tokens + t.output_tokens + t.cache_read_tokens + t.cache_creation_tokens
    const usd = r.costUsd ?? estimateUsd(r.model, t)
    const key = r.cwd ?? '(unknown folder)'
    const f = folders.get(key) ?? { folder: key, budget: binding?.code ?? UNTAGGED, sessions: new Set(), requests: 0, tokens: 0, est_usd: 0, unpriced: 0 }
    f.sessions.add(r.claudeSessionId)
    f.requests += 1
    f.tokens += total
    if (usd === null) f.unpriced += 1
    else f.est_usd += usd
    folders.set(key, f)
    wire.push({
      session_id: r.claudeSessionId,
      request_id: r.requestId,
      ts: r.ts,
      model: r.model,
      ...t,
      ...(r.costUsd !== null ? { cost_usd: r.costUsd } : {}),
      ...(binding ? { project_code_hash: binding.hash } : {}),
    })
  }
  const byFolder = [...folders.values()].map((f) => ({ ...f, sessions: f.sessions.size, est_usd: Math.round(f.est_usd * 100) / 100 }))
  const budgets = new Map()
  for (const f of byFolder) {
    const b = budgets.get(f.budget) ?? { budget: f.budget, sessions: 0, requests: 0, tokens: 0, est_usd: 0 }
    b.sessions += f.sessions
    b.requests += f.requests
    b.tokens += f.tokens
    b.est_usd = Math.round((b.est_usd + f.est_usd) * 100) / 100
    budgets.set(f.budget, b)
  }
  return { wire, folders: byFolder, budgets: [...budgets.values()] }
}

function renderPlan(summary) {
  const lines = [`Window ${summary.window.from} to ${summary.window.to}`]
  for (const f of summary.folders) {
    lines.push(`  ${f.folder}  ->  ${f.budget}: ${f.sessions} sessions, ${f.requests} requests, ${f.tokens} tokens, about $${f.est_usd.toFixed(2)}${f.unpriced ? ` (+${f.unpriced} unpriced)` : ''}`)
  }
  for (const b of summary.budgets) {
    lines.push(`Budget ${b.budget}: ${b.sessions} sessions, ${b.requests} requests, ${b.tokens} tokens, about $${b.est_usd.toFixed(2)}`)
  }
  const sv = summary.server ?? {}
  lines.push(summary.dry_run
    ? 'Dry run: nothing was sent. The estimate is local; the server\'s reply after the import is the figure that counts.'
    : `Imported: ${sv.records_new_rows ?? 0} rows, $${sv.usd_imported ?? '0'}; ${sv.rows_untagged ?? 0} untagged, ${sv.rows_duplicate ?? 0} already recorded, ${sv.refused_out_of_window ?? 0} outside the window.`)
  if (!summary.dry_run && sv.skipped_no_rate_card > 0) lines.push(`Not imported: ${sv.skipped_no_rate_card} rows of a model TokenScope has no price for. The import is complete, so they stay out; tell your TokenScope admin.`)
  return lines.join('\n')
}

async function postBatch({ cred, body, fetchImpl }) {
  let last
  for (let attempt = 1; attempt <= BATCH_ATTEMPTS; attempt++) {
    last = await call({ cred, leaf: 'import', method: 'POST', body, fetchImpl, timeoutMs: BATCH_TIMEOUT_MS })
    if (last.ok || (last.status !== undefined && last.status < 500)) return last
  }
  return last
}

export async function runImport(argv, { env, dir, projectsRoot = defaultProjectsRoot(), fetchImpl, refreshCredential, bindingFor, newId = randomUUID } = {}) {
  const opts = parseImportArgs(argv, { projectsRoot })
  const fail = (error, code = 1) => ({ code, out: { ok: false, error } })

  try {
    refreshCredential?.()
  } catch {
    // absent-ok: a stale cached token is reported by the status call below
  }
  const cred = resolveCredential({ tool: 'claude-code', dir, env })
  if (!cred.ok) return fail(`this device is not set up for TokenScope (${cred.reason}); run /tokenscope:setup`)

  const status = await call({ cred, leaf: 'import', method: 'GET', fetchImpl })
  if (!status.ok) return fail(`could not read the import window from the server (${status.reason}${status.detail ? `: ${status.detail}` : ''})`)
  const { window } = status.body
  if (status.body.tool !== 'claude-code') return fail('only a Claude Code device can import usage')
  if (status.body.complete) return fail(`usage was already imported for this device on ${status.body.completed_at}`, 2)

  const files = listTranscriptFiles(opts.projectsDir ?? projectsRoot, { subagents: true })
  const inWindow = collectRecords(files, new Date(window.from), new Date(Date.parse(window.to) - 1), Infinity)
  const { requests, noId } = foldRequests(inWindow.selected)
  const bind = bindingFor ?? ((cwd) => resolveFolderBinding(cwd))
  const bound = new Map()
  const bindingFor1 = (cwd) => {
    if (!bound.has(cwd)) bound.set(cwd, bind(cwd))
    return bound.get(cwd)
  }
  const plan = planImport(requests, bindingFor1)
  const summary = {
    ok: true,
    dry_run: opts.dryRun,
    window,
    transcripts_scanned: inWindow.filesScanned,
    requests: requests.length,
    skipped_no_request_id: noId,
    folders: plan.folders,
    budgets: plan.budgets,
  }
  if (opts.dryRun || plan.wire.length === 0) {
    if (plan.wire.length === 0) summary.note = 'No usage in the window; nothing to import.'
    return { code: 0, out: summary }
  }

  const importId = newId()
  const totals = { records_received: 0, records_new_rows: 0, rows_duplicate: 0, refused_out_of_window: 0, refused_invalid: 0, rows_in_project: 0, rows_untagged: 0, skipped_no_rate_card: 0, usd: 0 }
  for (let i = 0; i < plan.wire.length; i += BATCH_RECORDS) {
    const records = plan.wire.slice(i, i + BATCH_RECORDS)
    const final = i + BATCH_RECORDS >= plan.wire.length
    const r = await postBatch({ cred, body: { import_id: importId, final, records }, fetchImpl })
    if (!r.ok) {
      return { code: 1, out: { ...summary, ok: false, error: `batch ${i / BATCH_RECORDS + 1} failed (${r.reason}${r.detail ? `: ${r.detail}` : ''}); run the import again, what already landed is not counted twice`, server: totals } }
    }
    for (const k of Object.keys(totals)) if (k !== 'usd') totals[k] += r.body[k] ?? 0
    totals.usd += Number(r.body.usd_imported ?? 0)
  }
  summary.server = { ...totals, usd_imported: totals.usd.toFixed(2) }
  return { code: 0, out: summary }
}

export { renderPlan }

if (isMainModule(import.meta.url)) {
  rerunWithCleanEnv()
  try {
    const rt = await import('./plugin-runtime.mjs')
    const { mintBearer } = await import('./backfill.mjs')
    const argv = process.argv.slice(2)
    const { code, out } = await runImport(argv, {
      env: rt.trustedGlobalSettingsEnv(),
      dir: rt.claudeInstallStateDir(),
      refreshCredential: () => mintBearer(dirname(rt.resolveScriptsDir()), rt.safeProcessEnv()),
    })
    if (!out.ok) process.stderr.write(`[tokenscope] ${out.error}\n`)
    if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(out)}\n`)
    else if (out.ok) process.stdout.write(`${renderPlan(out)}\n`)
    process.exit(code)
  } catch (err) {
    process.stderr.write(`[tokenscope] ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}
